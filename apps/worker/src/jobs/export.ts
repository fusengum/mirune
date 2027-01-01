/**
 * exportジョブ1本の処理。保存先の映像を、書き出し先（NASなど）へコピーする。
 *
 * - キュー：`export`（ペイロードは`@mirune/shared/queue`の`ExportPayload`）。積む側はcoordinatorの`export.ts`
 * - 全録の書き込みが遅れている印（`isHeld`。coordinatorのhealthが置く）がある間は始めず、コピー中なら子を一時停止して待つ
 * - 再試行：{@link RetryLater}（目印がない、空きが足りない、元が途中で変わった、保存先のディスクが外れている、全録が遅れている）は
 *   試行を使わずに待ちに戻す。書き込みの失敗と打ち切りは、BullMQが再試行する
 * - 冪等性：作業用の名前に書き、読み直して確かめてからrenameする。同じ名前で同じ中身のファイルがあれば、書かずに済みにする
 *
 * 書き出し先の読み書きは子プロセス（`adapters/export-target.ts`）が行う。DBは見ない。
 *
 * @see docs/design/export.md §6
 * @module
 */
import { resolve } from 'node:path';
import type { Queue } from 'bullmq';
import { UnrecoverableError } from 'bullmq';
import type { Logger } from 'pino';
import { EXPORT_SPACE_MARGIN_BYTES } from '@mirune/shared/domain';
import { withDuplicateNumber } from '@mirune/shared/download/export-name';
import {
  type ExportPayload,
  type RegisterExportResult,
  type RegistryPayload,
  addReplacingFinished,
  jobIds,
} from '@mirune/shared/queue';
import { ExportTargetError, type ExportTargets } from '../adapters/export-target';
import type { StorageMarkerGuard } from '../adapters/storage-marker';
import { RetryLater, requireStorageMarker } from './convert';

const MINUTE = 60_000;
/** 止めるシグナルを見に行く間隔（ミリ秒） */
const CANCEL_POLL_MS = 1_000;
/** 重なりの番号の上限 */
const MAX_DUPLICATES = 99;

/** 取り消し（残すのをやめたなど）でコピーを止めた。失敗ではないので、再試行しない */
export class ExportCancelled extends Error {
  /** 取り消しを示す */
  constructor() {
    super('書き出しを取り消した');
    this.name = 'ExportCancelled';
  }
}

/** exportジョブに使うもの */
export interface ExportJobDeps {
  /** 結果の登録を依頼するキュー */
  registry: Pick<Queue<RegistryPayload>, 'add' | 'getJob'>;
  /** 書き出し先の操作 */
  targets: ExportTargets;
  /** 保存先のルート。元のファイルはこの下でなければならない */
  archiveRoot: string;
  /** このMiruneのインストールのID（目印と照合する。なければ空文字） */
  installId: string;
  log: Logger;
  storageGuard?: StorageMarkerGuard;
  /** 止めるシグナル（workerの停止） */
  signal?: AbortSignal;
  /** 取り消しのシグナルが出ているか */
  isCancelled?: () => Promise<boolean>;
  /** 全録の書き込みが遅れている印があるか */
  isHeld?: () => Promise<boolean>;
  onProgress?: (percent: number) => void;
}

/**
 * 元のファイルがある保存先が、つながっていることを確かめる。
 *
 * @param deps 保存先の目印の確認とログ
 * @param storagePath 保存先のパス
 * @throws {@link RetryLater} 保存先のディスクが外れているとき
 */
async function requireSource(deps: ExportJobDeps, storagePath: string): Promise<void> {
  await requireStorageMarker(deps.storageGuard, 'archive', deps.log);
  if ((await deps.storageGuard?.checkSubStorage(storagePath)) === false) {
    throw new RetryLater('保存先のディスクが見つからない', MINUTE);
  }
}

/**
 * exportジョブ1本の処理。
 *
 * @param deps registryキュー、書き出し先の操作、ログなど
 * @param payload 書き出し先と元のファイル
 * @returns registryへ登録を依頼した結果
 * @throws {UnrecoverableError} 元のファイルが保存先の外のとき
 * @throws {@link RetryLater} 条件が整うまで待つとき
 * @throws {@link ExportCancelled} 取り消されたとき
 * @throws {@link ExportTargetError} 書き込みの失敗と打ち切り（再試行する）
 */
export async function runExport(
  deps: ExportJobDeps,
  payload: ExportPayload,
): Promise<RegisterExportResult> {
  const archiveRoot = resolve(deps.archiveRoot);
  const source = resolve(payload.sourcePath);
  if (!source.startsWith(`${archiveRoot}/`)) {
    throw new UnrecoverableError(`元のファイルがMIRUNE_ARCHIVE_ROOTの外にある: ${source}`);
  }
  await requireSource(deps, payload.sourceStoragePath);
  if ((await deps.isCancelled?.()) === true) throw new ExportCancelled();
  if ((await deps.isHeld?.()) === true) throw new RetryLater('全録の書き込みが遅れている', MINUTE);

  const taken = new Set(payload.taken);
  const candidates = Array.from({ length: MAX_DUPLICATES }, (_, i) =>
    withDuplicateNumber(payload.relPath, i + 1),
  ).filter((name) => !taken.has(name));

  const stopper = new AbortController();
  const onOuterAbort = () => {
    stopper.abort();
  };
  deps.signal?.addEventListener('abort', onOuterAbort, { once: true });
  const poll = setInterval(() => {
    void deps
      .isCancelled?.()
      .then((flag) => {
        if (flag) {
          stopper.abort('cancelled');
        }
      })
      .catch(() => undefined);
  }, CANCEL_POLL_MS);

  let result: RegisterExportResult;
  try {
    const copied = await deps.targets.copy({
      dir: payload.dir,
      marker: { installId: deps.installId, target: payload.targetUuid },
      source,
      candidates,
      fileId: payload.fileId,
      bytesPerSec: payload.maxMbPerSec * 1_000_000,
      marginBytes: EXPORT_SPACE_MARGIN_BYTES,
      signal: stopper.signal,
      ...(deps.onProgress === undefined ? {} : { onProgress: deps.onProgress }),
      ...(deps.isHeld === undefined
        ? {}
        : {
            isHeld: deps.isHeld,
            onHold: (held: boolean) => {
              if (held)
                deps.log.warn(
                  { targetId: payload.targetId, mediaId: payload.mediaId },
                  '全録の書き込みが遅れているので、書き出しを止めて待つ',
                );
              else
                deps.log.info(
                  { targetId: payload.targetId, mediaId: payload.mediaId },
                  '全録の書き込みが追いついたので、書き出しを続ける',
                );
            },
          }),
    });
    result = { outcome: 'done', ...copied };
  } catch (error) {
    if (stopper.signal.reason === 'cancelled') throw new ExportCancelled();
    if (!(error instanceof ExportTargetError)) throw error;
    switch (error.code) {
      case 'marker':
        throw new RetryLater(error.message, MINUTE);
      case 'full':
        throw new RetryLater(error.message, 5 * MINUTE);
      case 'source_changed':
        throw new RetryLater(error.message, MINUTE);
      case 'source_gone':
        // ディスクが外れただけのときは、消えたことにしない
        await requireSource(deps, payload.sourceStoragePath);
        result = { outcome: 'missed' };
        break;
      default:
        throw error;
    }
  } finally {
    clearInterval(poll);
    deps.signal?.removeEventListener('abort', onOuterAbort);
  }

  await addReplacingFinished(
    deps.registry,
    'registry',
    { kind: 'register-export', targetId: payload.targetId, mediaId: payload.mediaId, result },
    { jobId: jobIds.registryExport(payload.targetId, payload.mediaId) },
  );
  deps.log.info(
    {
      targetId: payload.targetId,
      mediaId: payload.mediaId,
      outcome: result.outcome,
      ...(result.outcome === 'done' ? { verifyMode: result.verifyMode } : {}),
    },
    '書き出しが終わった',
  );
  return result;
}
