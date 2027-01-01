/**
 * 録画の書き出し先の確認と追加。置き場所の直下のフォルダーの一覧と、それぞれの目印・マウント・空きを確かめ、
 * 追加では行を作って目印を書く（書けなければ行を戻す）。
 *
 * 管理コマンド（`export target add`）と、設定の画面からの作業（`setup_tasks`の`probe-export`・`add-export`）が使う。
 * 書き出し先に触るのは子プロセスのアダプタ（`adapters/export-target.ts`）のみ。
 *
 * @see docs/design/export.md §2.3、§8.1
 * @module
 */
import {
  type Queryable,
  deleteExportTarget,
  exportTargets,
  findExportTargetByDir,
  insertExportTarget,
} from '@mirune/shared/db';
import type { ExportFolder, ExportTargetCreate } from '@mirune/shared/domain';
import {
  type ExportDirStatus,
  ExportTargetError,
  type ExportTargets,
} from '../../adapters/export-target';

/** 追加できない理由。画面と管理コマンドが文を付ける */
export type ExportAddProblem =
  'not_found' | 'registered' | 'unmounted' | 'other_mirune' | 'write_failed';

/** 追加できないとき */
export class ExportAddError extends Error {
  /**
   * @param problem 追加できない理由
   * @param message 内部の記録用の説明
   */
  constructor(
    readonly problem: ExportAddProblem,
    message: string,
  ) {
    super(message);
    this.name = 'ExportAddError';
  }
}

/**
 * 置き場所の直下のフォルダーを一覧にし、それぞれを確かめる。応答のないフォルダーは`timeout`とし、ほかを待たせない
 * （子プロセスはフォルダーごとに作るので、並べて確かめる）。
 *
 * @param db DB（登録済みのフォルダーを見る）
 * @param targets 書き出し先に触るアダプタ
 * @param installId このMiruneのインストールのID
 * @returns フォルダーごとの確認の結果（名前の順）
 * @throws 置き場所そのものを読めないとき
 */
export async function probeExportFolders(
  db: Queryable,
  targets: ExportTargets,
  installId: string,
): Promise<ExportFolder[]> {
  const [dirs, registered] = await Promise.all([
    targets.list(),
    db.select({ id: exportTargets.id, dir: exportTargets.dir }).from(exportTargets),
  ]);
  return Promise.all(
    dirs.map(async (dir): Promise<ExportFolder> => {
      const targetId = registered.find((row) => row.dir === dir)?.id ?? null;
      const base = { dir, targetId, sameFs: false, freeBytes: null, totalBytes: null };
      try {
        const status = await targets.check(dir);
        if (!status.exists) return { ...base, state: 'gone', marker: 'none' };
        return {
          ...base,
          state: 'ok',
          marker:
            status.marker === null
              ? 'none'
              : status.marker.installId === installId
                ? 'this'
                : 'other',
          sameFs: status.sameFs,
          freeBytes: status.free,
          totalBytes: status.total,
        };
      } catch (error) {
        const timeout = error instanceof ExportTargetError && error.code === 'timeout';
        return { ...base, state: timeout ? 'timeout' : 'error', marker: 'none' };
      }
    }),
  );
}

/**
 * 追加するフォルダーを確かめる。登録済み・見つからないときは例外にする。マウントがない・別のMiruneの目印がある
 * ことは、呼び出し側が利用者に確かめるので、結果に入れて返す。
 *
 * @param db DB
 * @param targets 書き出し先に触るアダプタ
 * @param installId このMiruneのインストールのID
 * @param dir 置き場所の直下のフォルダー名
 * @returns フォルダーの状態と、利用者に確かめること
 * @throws {ExportAddError} 登録済み（`registered`）、見つからない（`not_found`）とき
 */
export async function checkExportFolder(
  db: Queryable,
  targets: ExportTargets,
  installId: string,
  dir: string,
): Promise<{
  status: Extract<ExportDirStatus, { exists: true }>;
  unmounted: boolean;
  otherMirune: boolean;
}> {
  if ((await findExportTargetByDir(db, dir)) !== null) {
    throw new ExportAddError('registered', `フォルダーが登録済み: ${dir}`);
  }
  const status = await targets.check(dir);
  if (!status.exists) throw new ExportAddError('not_found', `フォルダーが見つからない: ${dir}`);
  return {
    status,
    unmounted: status.sameFs,
    otherMirune: status.marker !== null && status.marker.installId !== installId,
  };
}

/**
 * 書き出し先の行を作り、目印を書く。目印を書けなければ行を削除する。
 *
 * @param db DB
 * @param targets 書き出し先に触るアダプタ
 * @param installId このMiruneのインストールのID
 * @param input 追加の入力（検査済み）
 * @param status {@link checkExportFolder}で確かめたフォルダーの状態
 * @param now 現在時刻
 * @returns 作った書き出し先
 * @throws {ExportAddError} 目印を書けなかったとき（`write_failed`）
 */
export async function createExportTarget(
  db: Queryable,
  targets: ExportTargets,
  installId: string,
  input: Pick<
    ExportTargetCreate,
    'name' | 'dir' | 'scope' | 'content' | 'fallback' | 'layout' | 'existing'
  >,
  status: Extract<ExportDirStatus, { exists: true }>,
  now: Date,
): Promise<typeof exportTargets.$inferSelect> {
  const target = await insertExportTarget(db, input, status, now);
  try {
    await targets.mark(input.dir, { installId, target: target.uuid });
  } catch (error) {
    await deleteExportTarget(db, target.id);
    throw new ExportAddError(
      'write_failed',
      `目印を書けなかった: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return target;
}

/**
 * 設定の画面からの追加。確かめ、利用者が確認していない注意があれば追加しない。
 *
 * @param db DB
 * @param targets 書き出し先に触るアダプタ
 * @param installId このMiruneのインストールのID
 * @param input 追加の入力（検査済み。確認の印を含む）
 * @param now 現在時刻
 * @returns 作った書き出し先
 * @throws {ExportAddError} 追加できないとき
 */
export async function addExportTargetConfirmed(
  db: Queryable,
  targets: ExportTargets,
  installId: string,
  input: ExportTargetCreate,
  now: Date,
): Promise<typeof exportTargets.$inferSelect> {
  const checked = await checkExportFolder(db, targets, installId, input.dir);
  if (checked.otherMirune && !input.acceptOtherMirune) {
    throw new ExportAddError('other_mirune', `別のMiruneの目印がある: ${input.dir}`);
  }
  if (checked.unmounted && !input.acceptUnmounted) {
    throw new ExportAddError('unmounted', `マウントがない: ${input.dir}`);
  }
  return createExportTarget(db, targets, installId, input, checked.status, now);
}
