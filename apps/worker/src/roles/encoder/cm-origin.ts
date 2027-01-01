/**
 * 変換済みの再生の原点を読むジョブと、変換済みのサムネイルを取り直すジョブ、DR（放送画質）のまま残した番組の
 * サムネイルを作るジョブ（`broadcast-thumbnail`。docs/design/dr-store.md §4）を処理するロール。
 *
 * - キュー：`cm-origin`（ペイロードは`@mirune/shared/queue`の`cmOriginPayloadSchema`。workerが受け取ったらparseする）
 * - 積む側：coordinator（`roles/coordinator/cm-detect.ts`が再生の原点の読み取りを、`roles/coordinator/thumbnail-redo.ts`がサムネイルの取り直しとDRのサムネイルを積む）。結果はregistryキューで返す
 * - 再試行：2回まで試す（30秒あと）。同じ入力なら同じ結果になるので、再実行しても安全（冪等）
 * - 最後まで失敗したとき：何も登録しない。再生の原点が空のままの行は、coordinatorの片づけが積み直す
 *
 * ffprobeを1回動かすだけなので、ロックも変換の時間帯の絞りも見ず、すぐ動かす。ロゴを使い始めたとき、確かめの結果をそのまま
 * 登録した番組は、番組ごとの検出（cm-detect）を通らないので、変換済みの再生の原点がここで埋まる。
 * 読めたらregister-cm-originで返す。ファイルがない・読めないときは何も返さない。
 *
 * @see docs/design/cm-detection.md §4.6
 * @module
 */
import { rename, rm } from 'node:fs/promises';
import { type Job, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { thumbnailSeekSec } from '@mirune/shared/domain';
import {
  BULL_PREFIX,
  type CmOriginPayload,
  type BroadcastThumbnailPayload,
  type ConvertedThumbnailPayload,
  type MiruneQueues,
  type RegistryPayload,
  cmOriginPayloadSchema,
  jobIds,
  queueNames,
} from '@mirune/shared/queue';
import { thumbnail } from '../../adapters/ffmpeg/ffmpeg';
import { PathRejected, resolveExistingFileInside } from '../../adapters/storage';
import { readConvertedOrigin } from '../../jobs/cm/fetch-record';

/** 変換済みの再生の原点を読むworkerの設定 */
export interface CmOriginWorkerOptions {
  /** BullMQに使うRedis接続 */
  redis: Redis;
  /** 結果を登録するキュー */
  queues: Pick<MiruneQueues, 'registry'>;
  /** ffprobeの実行ファイルのパス */
  ffprobe: string;
  /** サムネイルの取り直し（converted-thumbnail）に使う。なければそのジョブは失敗にする */
  ffmpeg: string | null;
  /** 変換済みの保存先のルート（MIRUNE_ARCHIVE_ROOT） */
  archiveRoot: string;
  /** ログの出力先 */
  log: Logger;
}

/** 1件の処理が使うもの（Workerのoptionsの一部。registryは積むだけ） */
export interface CmOriginDeps {
  registry: {
    add: (name: string, data: RegistryPayload, opts: { jobId: string }) => Promise<unknown>;
  };
  ffprobe: string;
  ffmpeg: string | null;
  archiveRoot: string;
  log: Logger;
}

/** 再生の原点を読んだ結果 */
export interface CmOriginResult {
  /** registered：登録した。missing：ファイルがない。unreadable：読めなかった */
  outcome: 'registered' | 'missing' | 'unreadable';
}

/**
 * 1件を処理する。テストから直接呼べるよう、Workerと分ける。
 *
 * @param options - 処理が使うもの
 * @param payload - 再生の原点を読む対象の変換済み
 * @param now - ジョブIDに使う現在時刻（ミリ秒）。既定は`Date.now`
 * @returns 処理の結果
 */
export async function runCmOrigin(
  options: CmOriginDeps,
  payload: Extract<CmOriginPayload, { kind: 'converted-origin' }>,
  now: () => number = Date.now,
): Promise<CmOriginResult> {
  const { log } = options;
  let path: string;
  try {
    path = await resolveExistingFileInside(options.archiveRoot, payload.path);
  } catch (error) {
    if (!(error instanceof PathRejected)) throw error;
    log.warn(
      { code: error.code, mediaId: payload.mediaId },
      '変換済みのファイルがないので、再生の原点を読まない',
    );
    return { outcome: 'missing' };
  }
  const playOriginPts = await readConvertedOrigin(options.ffprobe, path);
  if (playOriginPts === null) {
    log.warn({ mediaId: payload.mediaId }, '変換済みの再生の原点を読めなかった');
    return { outcome: 'unreadable' };
  }
  await options.registry.add(
    'register-cm-origin',
    { kind: 'register-cm-origin', mediaId: payload.mediaId, playOriginPts },
    { jobId: jobIds.registryCmOrigin(payload.mediaId, now()) },
  );
  return { outcome: 'registered' };
}

/**
 * 変換済みのサムネイルを取り直す。位置は`thumbnailSeekSec`：CMの解析があれば本編の区間から、
 * なければ番組の長さから。取れたら同じ場所へ置き直し（取れなければ今のサムネイルのまま）、行が空だったときのために
 * register-thumbnailで返す。ここで失敗しても、変換やCM解析は失敗にしない（別のジョブ）。
 *
 * DR（放送画質）のまま残した番組（`broadcast-thumbnail`）も同じ道で、DRのファイルの隣に作る。DRは位置のキーフレームを
 * 1コマだけデコードし、ファイル全体は読まない（docs/design/dr-store.md §4）。
 *
 * @param options - 処理が使うもの
 * @param payload - 取り直す対象の変換済み（またはDRのファイル）と、CMの解析結果
 * @param now - ジョブIDに使う現在時刻（ミリ秒）。既定は`Date.now`
 * @returns 処理の結果。ファイルがなければmissing
 * @throws ffmpegがないとき、またはffmpegが失敗したとき
 * @see docs/design/thumbnails.md §3
 */
export async function runConvertedThumbnail(
  options: CmOriginDeps,
  payload: ConvertedThumbnailPayload | BroadcastThumbnailPayload,
  now: () => number = Date.now,
): Promise<{ outcome: 'registered' | 'missing' }> {
  const { log, ffmpeg } = options;
  if (ffmpeg === null) throw new Error('ffmpegがないので、サムネイルを取り直せない');
  const broadcast = payload.kind === 'broadcast-thumbnail';
  let path: string;
  try {
    path = await resolveExistingFileInside(options.archiveRoot, payload.path);
    // 置き先は変換済みの隣の.jpgだけ（保存先の外へ書かない）
    if (payload.thumbnailPath !== payload.path.replace(/\.ts$/, '.jpg')) {
      throw new PathRejected('invalid_path', 'サムネイルの置き先が録画のファイルの隣でない');
    }
  } catch (error) {
    if (!(error instanceof PathRejected)) throw error;
    log.warn({ code: error.code, mediaId: payload.mediaId }, 'サムネイルの取り直しを見送った');
    return { outcome: 'missing' };
  }
  // ファイルの0秒（format.start_time）のPTS。DRも同じ値を使う（再生の原点ではない。docs/design/thumbnails.md §2.1）
  const fileOriginPts = await readConvertedOrigin(options.ffprobe, path);
  const durationSec = payload.durationMs === null ? null : payload.durationMs / 1000;
  const at = thumbnailSeekSec(
    durationSec,
    payload.cm === null ? null : { ...payload.cm, fileOriginPts },
    (payload.leadMs ?? 0) / 1000,
  );
  const temp = payload.thumbnailPath.replace(/\.jpg$/, '.redo.jpg');
  try {
    await thumbnail(ffmpeg, path, temp, at, undefined, broadcast);
    await rename(temp, payload.thumbnailPath);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  log.info(
    { mediaId: payload.mediaId, atSec: at, cm: payload.cm !== null },
    broadcast ? 'DR（放送画質）のサムネイルを作った' : 'サムネイルを取り直した',
  );
  await options.registry.add(
    'register-thumbnail',
    { kind: 'register-thumbnail', mediaId: payload.mediaId, thumbnailPath: payload.thumbnailPath },
    { jobId: `registry-thumbnail-${payload.mediaId}-${now()}` },
  );
  return { outcome: 'registered' };
}

/**
 * 変換済みの再生の原点を読むworkerを始める。
 *
 * @param options - workerの設定
 * @returns 起動したBullMQのworker
 */
export function startCmOriginWorker(options: CmOriginWorkerOptions): Worker<CmOriginPayload> {
  const { redis, log } = options;
  const processor = async (job: Job<CmOriginPayload>) => {
    const payload = cmOriginPayloadSchema.parse(job.data);
    const deps: CmOriginDeps = {
      registry: options.queues.registry,
      ffprobe: options.ffprobe,
      ffmpeg: options.ffmpeg,
      archiveRoot: options.archiveRoot,
      log: log.child({ jobId: job.id, mediaId: payload.mediaId }),
    };
    return payload.kind === 'converted-origin'
      ? runCmOrigin(deps, payload)
      : runConvertedThumbnail(deps, payload);
  };
  const worker = new Worker<CmOriginPayload>(queueNames.cmOrigin, processor, {
    connection: redis,
    prefix: BULL_PREFIX,
    concurrency: 1,
    maxStalledCount: 3,
  });
  worker.on('error', (error) => {
    log.error({ err: error, queue: worker.name }, 'キューの処理でエラー');
  });
  worker.on('failed', (job, error) => {
    log.warn(
      { err: error, queue: worker.name, jobId: job?.id },
      '変換済みの再生の原点を読むジョブが失敗した',
    );
  });
  return worker;
}
