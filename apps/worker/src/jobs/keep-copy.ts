/**
 * keep-copyジョブ1本の処理。残した番組の放送画質を、上書きされる前にarchiveへコピーする。
 *
 * - キュー：`keep-copy`（ペイロードは`@mirune/shared/queue`の`KeepCopyPayload`）
 * - 積む側：coordinatorの`roles/coordinator/keep-copy.ts`。処理するロールは`roles/encoder`
 * - 再試行：{@link RetryLater}（記録がまだ書かれている、空きが足りない、ディスクが外れている）は試行を使わずに待ちに戻す。
 *   記録が上書きされた（`KEEP_COPY_GONE`）、保存先の設定の誤りなどは`UnrecoverableError`で再試行しない
 * - 冪等性：コピーは`.partial`に書き、検証してからrenameする。途中で落ちても最終の名前のファイルは完全なものだけで、
 *   同じ入力で作り直せる
 * - 最後まで失敗したとき：failedに残す。「残すのをやめる」で止めたとき（{@link KeepCopyCancelled}）は、何も登録せずに終わる
 *
 * 読み方は、同じマシンにリングがあれば直接（`adapters/playback/ring.ts`）、なければmirakcの`/records/{id}/stream`
 * （fetchではなくnode:http。理由は`adapters/http-download.ts`）。全録から外した局のリングは、直接読むのみ。
 * 結果はregistryキューに登録を依頼する。DBは見ない（別のマシンでも動く）。
 *
 * コピーの途中で記録が上書きされていないかを、コピーのあとに確かめる（読み終えたあとも記録が同じ場所にあること）。
 * 上書きされていたら、コピーを捨ててKEEP_COPY_GONEで失敗にする（壊れたコピーを「残した」ことにしない）。
 *
 * 全録の書き込みが遅れている印（`isHeld`。coordinatorのhealthが置く）がある間は、コピーを始めずにあとへ回し、コピー中なら
 * 読み書きを止めて印が消えるのを待つ（docs/design/dr-store.md §2.3）。
 *
 * @see docs/design/retention.md §6
 * @module
 */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { open, rename, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Queue } from 'bullmq';
import { UnrecoverableError } from 'bullmq';
import type { Logger } from 'pino';
import { MirakcApiError, type MirakcClient } from '@mirune/shared/mirakc';
import {
  KEEP_COPY_GONE,
  type KeepCopyPayload,
  type RegisterKeepCopyResult,
  type RegistryPayload,
  addReplacingFinished,
  jobIds,
} from '@mirune/shared/queue';
import { HttpStatusError, openStream } from '../adapters/http-download';
import { DR_COPY_REST, yielding } from '../adapters/paced';
import { type RingLocation, locateRecord, streamRing } from '../adapters/playback/ring';
import { TS_PACKET } from '../adapters/playback/ts-time';
import { TsInspector } from '../adapters/tsinspect';
import {
  PathRejected,
  ensureDir,
  freeBytes,
  isEnoSpace,
  removeFileInside,
  resolveExistingFileInside,
  resolveInside,
} from '../adapters/storage';
import { RetryLater, requireStorageMarker } from './convert';
import { errorsInProgram } from './convert-diagnostics';
import type { StorageMarkerGuard } from '../adapters/storage-marker';
import { timeshiftClient } from '../adapters/timeshift-client';

const MINUTE = 60_000;
/** コピー先の空きに、元の大きさのほかに求める余裕 */
const SPACE_MARGIN_BYTES = 1_000_000_000;

/** keep-copyの設定 */
export interface KeepCopyConfig {
  /** 保存先のルート。payloadの保存先はこの下でなければならない */
  archiveRoot: string;
  /** 全録のリングの保存先のルート。payloadのリングのパスはこの下でなければならない（外ならリングを使わずAPIで読む） */
  ringRoot: string;
}

/**
 * 「残すのをやめる」で、コピーを止めた。書きかけのファイルは消してある。失敗ではないので、再試行しない
 * （ジョブは何も登録せずに終わる）
 */
export class KeepCopyCancelled extends Error {
  /** 利用者が「残すのをやめる」を選択したことを示す */
  constructor() {
    super('残すのをやめられたので、コピーを止めた');
    this.name = 'KeepCopyCancelled';
  }
}

/** 止めるシグナルを見に行く間隔（ミリ秒） */
const CANCEL_POLL_MS = 1_000;
/** 進み具合を知らせる間隔（ミリ秒） */
const PROGRESS_EVERY_MS = 3_000;

/** keep-copyに使うもの（キュー、設定、ログ、中断の手段） */
export interface KeepCopyDeps {
  /** 結果の登録を依頼するキュー */
  registry: Pick<Queue<RegistryPayload>, 'add' | 'getJob'>;
  /** keep-copyの設定 */
  config: KeepCopyConfig;
  /** ログ */
  log: Logger;
  /** 保存先のマーカーの確かめ。変換済みの保存先のマーカーがなければ、コピーを始めずにあとでやり直す。なければ確かめない */
  storageGuard?: StorageMarkerGuard;
  /** テストで差し替える。既定はpayloadのURLへの本物のクライアント */
  createClient?: (baseUrl: string) => MirakcClient;
  /** 現在時刻（ミリ秒）。テストで差し替える。既定は`Date.now` */
  now?: () => number;
  /** 止めるシグナル。コピーを打ち切る */
  signal?: AbortSignal;
  /** 「残すのをやめる」のシグナルが出ているか（coordinatorがRedisに置く）。出ていればコピーを止めて書きかけを消す */
  isCancelled?: () => Promise<boolean>;
  /** 全録の書き込みが遅れている印があるか（coordinatorがRedisに置く）。ある間は始めず、コピー中なら読み書きを止めて待つ */
  isHeld?: () => Promise<boolean>;
  /** 進み具合（0〜100の整数）。数秒に1回、変わったときだけ */
  onProgress?: (percent: number) => void;
}

/** 実行中のBullMQのジョブのうち、keep-copyが使う部分 */
export interface KeepCopyJob {
  /** ジョブのID */
  id: string;
  /** 前に失敗した回数（最初は0） */
  attemptsMade: number;
}

/**
 * ペイロードのリングのパスから、記録のリング上の位置を求める。
 *
 * @param config リングのルートを含む設定
 * @param ring ペイロードのリング（TSファイルとデータファイルのパス）
 * @param recordId データファイルの中の記録の番号
 * @returns 記録の位置。リングのパスがルートの外（このマシンにリングがない）ならnull
 */
async function locate(
  config: KeepCopyConfig,
  ring: NonNullable<KeepCopyPayload['ring']>,
  recordId: number,
): Promise<RingLocation | null> {
  try {
    const [tsFile, dataFile] = await Promise.all([
      resolveExistingFileInside(config.ringRoot, ring.tsFile),
      resolveExistingFileInside(config.ringRoot, ring.dataFile),
    ]);
    return await locateRecord({ tsFile, dataFile, recordId });
  } catch (error) {
    if (error instanceof PathRejected) return null; // このマシンにリングがない
    throw error;
  }
}

/**
 * 同期バイト（0x47）を確かめる（先頭と、最後の1パケット）。
 *
 * @param path 確かめるファイル
 * @param size ファイルの大きさ（バイト）
 * @returns どちらも0x47ならtrue
 */
async function checkSyncBytes(path: string, size: number): Promise<boolean> {
  const handle = await open(path, 'r');
  try {
    const first = Buffer.alloc(1);
    await handle.read(first, 0, 1, 0);
    if (first[0] !== 0x47) return false;
    const lastStart = size - (size % TS_PACKET) - TS_PACKET;
    if (lastStart <= 0) return true;
    const last = Buffer.alloc(1);
    await handle.read(last, 0, 1, lastStart);
    return last[0] === 0x47;
  } finally {
    await handle.close();
  }
}

/**
 * keep-copyジョブ1本の処理。コピーが終わるまで、最終の名前のファイルは作らない（.partialに書いて、検証して、renameする）。
 * 途中で落ちても、最終の名前のファイルは完全なものだけになる。
 *
 * @param deps registryキュー、設定、ログ、中断の手段
 * @param payload コピーする記録と、コピー先
 * @param job 実行中のジョブ（試行の回数）
 * @returns registryへ登録を依頼した結果と同じ内容
 * @throws {UnrecoverableError} 保存先が`MIRUNE_ARCHIVE_ROOT`の外、記録が上書きされた、記録が見つからないとき
 * @throws {RetryLater} 記録がまだ書かれている、空きが足りない、保存先のディスクが外れているとき
 * @throws {KeepCopyCancelled} 「残すのをやめる」でコピーを止めたとき
 */
export async function runKeepCopy(
  deps: KeepCopyDeps,
  payload: KeepCopyPayload,
  job: KeepCopyJob,
): Promise<RegisterKeepCopyResult> {
  const { config } = deps;
  const log = deps.log.child({
    jobId: job.id,
    mediaId: payload.mediaId,
    programId: payload.programId,
    recorder: payload.recorder,
    recordId: payload.recordId,
    source: payload.source,
  });
  const now = deps.now ?? Date.now;
  const startedAt = now();

  // 保存先はMIRUNE_ARCHIVE_ROOTの下だけ（設定の誤りや不正なペイロードで別の場所へ書かない）
  const archiveRoot = resolve(config.archiveRoot);
  const targetPath = resolve(payload.targetStorage.path);
  if (targetPath !== archiveRoot && !targetPath.startsWith(`${archiveRoot}/`)) {
    throw new UnrecoverableError(
      `保存先 ${payload.targetStorage.path} がMIRUNE_ARCHIVE_ROOT（${archiveRoot}）の外にある`,
    );
  }
  const dest = resolveInside(payload.targetStorage.path, payload.targetRelPath);
  const partial = `${dest}.partial`;
  // 保存先のディスクが外れているあいだは、ルートのディスクへ書かない（あとでやり直す）
  await requireStorageMarker(deps.storageGuard, 'archive', log);

  // 書きかけのファイルを消す。消せるのは、保存先とMIRUNE_ARCHIVE_ROOTの両方の下の通常ファイルのみ
  const removePartial = async (): Promise<void> => {
    await removeFileInside([targetPath, archiveRoot], partial).catch((error: unknown) => {
      log.warn({ err: error, partial }, '書きかけのファイルを消せなかった');
    });
  };
  if ((await deps.isCancelled?.()) === true) throw new KeepCopyCancelled();
  if ((await deps.isHeld?.()) === true)
    throw new RetryLater('全録の書き込みが遅れているので、コピーを始めずに待つ', MINUTE);

  const client = (deps.createClient ?? ((baseUrl: string) => timeshiftClient(baseUrl)))(
    payload.mirakcABaseUrl,
  );

  // 全録から外した局のリングは直接読むしかない。全録の録画先のディスクが外れているあいだは、読めないのを待つ
  if (payload.source === 'detached') await requireStorageMarker(deps.storageGuard, 'ring', log);
  const ring =
    payload.ring === undefined ? null : await locate(config, payload.ring, payload.recordId);
  if (payload.source === 'detached' && ring === null) {
    if (payload.ring !== undefined) {
      // ringが読めて記録がないのか、リングがこのマシンにないのかは区別しない（どちらもここでは読めない）
      throw new Error('全録から外した局のリングを、このマシンでは読めない');
    }
    throw new UnrecoverableError('全録から外した局のリングの場所がない');
  }

  // 準備：大きさを決める。全録中の記録はAPIの値、外した局のリングはDBの値
  let size: number;
  let recordSpan: { startMs: number; durationMs: number } | undefined;
  if (payload.source === 'timeshift') {
    let record;
    try {
      record = await client.getRecord(payload.recorder, payload.recordId);
    } catch (error) {
      if (error instanceof MirakcApiError && error.status === 404) {
        throw new UnrecoverableError(`${KEEP_COPY_GONE}（コピーを始める前）`);
      }
      throw error;
    }
    if (record.recording) throw new RetryLater('記録がまだ書かれている', MINUTE);
    size = record.size;
    // コピーするのは、いまの（書き終わった）記録。始まりと長さを、登録で行に書く
    if (record.duration > 0)
      recordSpan = { startMs: record.startTime, durationMs: record.duration };
  } else {
    size = payload.expectedSizeBytes;
  }
  if (!(size > 0)) throw new Error('コピーする記録の大きさが分からない');

  await ensureDir(dirname(dest));
  const need = size + SPACE_MARGIN_BYTES;
  const free = await freeBytes(dirname(dest));
  if (free < need)
    throw new RetryLater(`保存先の空きが足りない（要${need}、空き${free}）`, 5 * MINUTE);

  log.info({ size, reader: ring === null ? 'api' : 'ring', dest }, 'コピーを始める');
  const hash = createHash('sha256');
  // 変換しない番組の受信の状態（乱れ・スクランブル）を、読みながら数える（もう1回は読まない）
  const inspector = new TsInspector();
  let written = 0;
  // 止める合図（残すのをやめられた）を見ながらコピーする。止めるときは、読み書きを打ち切る
  const stopper = new AbortController();
  let cancelled = false;
  // 全録の書き込みが遅れている間はtrue。下のgateが読み書きを止める
  let held = false;
  const onOuterAbort = () => {
    stopper.abort();
  };
  deps.signal?.addEventListener('abort', onOuterAbort, { once: true });
  const watch = () => {
    void deps
      .isCancelled?.()
      .then((flag) => {
        if (flag) {
          cancelled = true;
          stopper.abort();
        }
      })
      .catch(() => undefined);
    void deps
      .isHeld?.()
      .then((flag) => {
        if (flag !== held) {
          held = flag;
          if (flag) log.warn('全録の書き込みが遅れているので、コピーの読み書きを止めて待つ');
          else log.info('全録の書き込みが追いついたので、コピーを続ける');
        }
      })
      .catch(() => undefined);
  };
  // 始める前の確かめのあとに立った印も、最初のチャンクの前に効かせる
  watch();
  const poll = setInterval(watch, CANCEL_POLL_MS);
  // 印がある間は、チャンクを先へ渡さない（読む側も背圧で止まる）。止める合図が出たら待たずに通す
  const gate = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const go = () => {
        if (held && !stopper.signal.aborted) setTimeout(go, CANCEL_POLL_MS);
        else callback(null, chunk);
      };
      go();
    },
  });
  let lastPercent = -1;
  let lastReportAt = 0;
  try {
    const source =
      ring !== null
        ? streamRing(ring, 0, size)
        : await (async () => {
            const url = client.recordStreamUrl(payload.recorder, payload.recordId);
            try {
              return await openStream(url, stopper.signal);
            } catch (error) {
              if (
                error instanceof HttpStatusError &&
                (error.status === 404 || error.status === 204)
              ) {
                throw new UnrecoverableError(`${KEEP_COPY_GONE}（HTTP ${error.status}）`);
              }
              throw error;
            }
          })();
    const tally = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk);
        inspector.push(chunk);
        written += chunk.length;
        const percent = Math.min(100, Math.floor((written / size) * 100));
        const at = now();
        if (percent !== lastPercent && at - lastReportAt >= PROGRESS_EVERY_MS) {
          lastPercent = percent;
          lastReportAt = at;
          deps.onProgress?.(percent);
        }
        callback(null, chunk);
      },
    });
    await pipeline(source, gate, yielding(DR_COPY_REST), tally, createWriteStream(partial), {
      signal: stopper.signal,
    });
    const handle = await open(partial, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }

    const onDisk = (await stat(partial)).size;
    if (onDisk !== size || written !== size) {
      throw new Error(`コピーの大きさが合わない（${onDisk} / ${size}）`);
    }
    if (!(await checkSyncBytes(partial, size))) {
      throw new Error('コピーの中身が放送の映像の形になっていない');
    }

    // 読んでいる間に上書きされていないか。mirakcの記録が同じ場所にあること、リングの記録の場所が変わっていないこと
    if (payload.source === 'timeshift') {
      try {
        const after = await client.getRecord(payload.recorder, payload.recordId);
        if (after.size !== size)
          throw new UnrecoverableError(`${KEEP_COPY_GONE}（大きさが変わった）`);
      } catch (error) {
        if (error instanceof MirakcApiError && error.status === 404) {
          throw new UnrecoverableError(`${KEEP_COPY_GONE}（コピー中）`);
        }
        throw error;
      }
      if (ring !== null && payload.ring !== undefined) {
        const again = await locate(config, payload.ring, payload.recordId);
        if (again?.startPos !== ring.startPos) {
          throw new UnrecoverableError(`${KEEP_COPY_GONE}（リングの記録の場所が変わった）`);
        }
      }
    }
    // 最後の確認：ここまでに止める合図が出ていたら、置かない
    if ((await deps.isCancelled?.()) === true) {
      cancelled = true;
      throw new KeepCopyCancelled();
    }
    // コピーのあいだに保存先のディスクが外れていないこと
    await requireStorageMarker(deps.storageGuard, 'archive', log);
    await rename(partial, dest);
  } catch (error) {
    await removePartial();
    if (cancelled) throw new KeepCopyCancelled();
    if (isEnoSpace(error)) throw new RetryLater('保存先の空きが足りない', 5 * MINUTE);
    throw error;
  } finally {
    clearInterval(poll);
    deps.signal?.removeEventListener('abort', onOuterAbort);
  }

  const inspection = inspector.finish();
  const inProgram = errorsInProgram(inspection, payload.errorWindow);
  const result: RegisterKeepCopyResult = {
    storageId: payload.targetStorage.id,
    path: dest,
    sizeBytes: size,
    sha256: hash.digest('hex'),
    ...(recordSpan === undefined ? {} : { record: recordSpan }),
    errors: {
      tei: inProgram.tei,
      ccErrors: inProgram.ccErrors,
      scrambled: inspection.scrambledPackets,
    },
    metrics: {
      sourceUndecodedPusi: inspection.undecodedPusi,
      ...(inProgram.excluded
        ? { sourceTeiAll: inspection.tei, sourceCcErrorsAll: inspection.ccErrors }
        : {}),
      reader: ring === null ? 'api' : 'ring',
      attempt: job.attemptsMade + 1,
      totalSeconds: Math.round(((now() - startedAt) / 1000) * 10) / 10,
      bytes: size,
    },
  };
  await addReplacingFinished(
    deps.registry,
    'registry',
    { kind: 'register-keep-copy', mediaId: payload.mediaId, result },
    { jobId: jobIds.registryKeepCopy(payload.mediaId) },
  );
  log.info(
    { path: dest, sizeBytes: size, totalSeconds: result.metrics.totalSeconds },
    'コピーが終わった',
  );
  return result;
}
