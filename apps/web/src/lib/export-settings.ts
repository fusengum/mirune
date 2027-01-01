/**
 * 設定の「録画のバックアップ」のサーバー側。書き出し先の一覧（カードに出す形）、追加・変更・削除・再実行の処理。
 *
 * `/api/settings/export/*`のroute handlerと、`/settings/storage`・`/settings/storage/export`の画面から呼ばれる。
 * 検査とDBの書き方は管理コマンド（`mirune admin export`）と同じものを`@mirune/shared`から使う。フォルダーの確認と
 * 追加（目印の書き込み）は、webからは書き出し先に触れないため、`setup_tasks`の作業でcoordinatorに頼む。
 *
 * @see docs/design/export.md §8.1
 * @module
 */
import { z } from 'zod';
import {
  type Database,
  type ExportTargetSummary,
  deleteExportTarget,
  estimateExportCopy,
  findExportTargetByDir,
  getExportTarget,
  loadExportTargetSummaries,
  resetExportFiles,
  updateExportTarget,
} from '@mirune/shared/db';
import {
  type ExportContent,
  type ExportLayout,
  type ExportScope,
  type ExportTargetState,
  exportContents,
  exportScopes,
  exportTargetCreateSchema,
  exportTargetUpdateSchema,
} from '@mirune/shared/domain';
import { json } from './api';
import { getDb } from './db';
import { createSetupTask } from './setup';
import { removeExportJobs, signalReconcile, signalSetupTask } from './signals';
import { loadStoreMode } from './store-mode';

/** カードに出す書き出し先1つ（JSONでも運べる形。時刻はISO 8601） */
export interface ExportTargetView {
  id: number;
  name: string;
  dir: string;
  scope: ExportScope;
  content: ExportContent;
  fallback: boolean;
  layout: ExportLayout;
  enabled: boolean;
  state: ExportTargetState;
  freeBytes: number | null;
  totalBytes: number | null;
  done: number;
  /** 待ちとコピー中 */
  waiting: number;
  failed: number;
  skipped: number;
  lost: number;
  missedRecent: number;
  recopiedRecent: number;
  lastExportedAt: string | null;
  checkedAt: string | null;
  /** 取り違えを疑ったときの見つからなかった本数。疑いがなければnull */
  suspectCount: number | null;
}

/** 設定の画面に渡すもの */
export interface ExportSettingsView {
  targets: ExportTargetView[];
  /** 番組の残し方（変換して残す方式で「すべての録画」とDRを選択したときの注意に使う） */
  storeMode: 'convert' | 'dr';
}

/**
 * 書き出し先の要約を、カードに出す形にする
 *
 * @param summary 書き出し先の要約
 * @returns カードに出す形
 */
export function toExportTargetView(summary: ExportTargetSummary): ExportTargetView {
  const { target, counts } = summary;
  return {
    id: target.id,
    name: target.name,
    dir: target.dir,
    scope: target.scope,
    content: target.content,
    fallback: target.fallback,
    layout: target.layout,
    enabled: target.enabled,
    state: target.state,
    freeBytes: target.freeBytes,
    totalBytes: target.totalBytes,
    done: counts.done,
    waiting: counts.pending + counts.copying,
    failed: counts.failed,
    skipped: counts.skipped,
    lost: counts.lost,
    missedRecent: summary.missedRecent,
    recopiedRecent: summary.recopiedRecent,
    lastExportedAt: summary.lastExportedAt?.toISOString() ?? null,
    checkedAt: target.checkedAt?.toISOString() ?? null,
    suspectCount: target.suspectCount,
  };
}

/**
 * 書き出し先の一覧と、番組の残し方を読む
 *
 * @param db DB
 * @param now 現在時刻
 * @returns 設定の画面に渡すもの
 */
export async function loadExportSettings(db: Database, now: Date): Promise<ExportSettingsView> {
  const [summaries, storeMode] = await Promise.all([
    loadExportTargetSummaries(db, now),
    loadStoreMode(db),
  ]);
  return { targets: summaries.map(toExportTargetView), storeMode };
}

/**
 * URLの番号を読む
 *
 * @param raw URLの番号の文字列
 * @returns 番号。正の整数でなければnull
 */
export const parseTargetId = (raw: string): number | null =>
  /^\d{1,15}$/.test(raw) && Number(raw) > 0 ? Number(raw) : null;

/**
 * フォルダーの確認（置き場所の直下の一覧と、目印・マウント・空き）をcoordinatorに頼む。結果は作業を読む
 *
 * @param userId 頼んだユーザーの番号
 * @returns 202（`{ taskId, enqueued: true }`）。積めなければ502（同じ本文）
 */
export async function handleExportScan(userId: number | null): Promise<Response> {
  const created = await createSetupTask(
    getDb(),
    userId,
    { kind: 'probe-export' },
    { enqueue: signalSetupTask },
  );
  return json(created.enqueued ? 202 : 502, { taskId: created.id, enqueued: created.enqueued });
}

const estimateSchema = z.object({
  scope: z.enum(exportScopes),
  content: z.enum(exportContents),
  fallback: z.boolean(),
});

/**
 * すでにある番組のうちコピーするものの本数と大きさを見積もる（追加の確認に出す）
 *
 * @param request 本文は`{ scope, content, fallback }`
 * @returns 200（`{ programs, bytes }`）、400（`bad_request`）
 */
export async function handleExportEstimate(request: Request): Promise<Response> {
  const body = estimateSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const db = getDb();
  return json(200, await estimateExportCopy(db, body.data, await loadStoreMode(db)));
}

/**
 * 書き出し先の追加をcoordinatorに頼む（フォルダーを確かめ直し、行を作って目印を書く）。結果は作業を読む
 *
 * @param request 本文は`exportTargetCreateSchema`のJSON
 * @param userId 頼んだユーザーの番号
 * @returns 202（`{ taskId, enqueued: true }`）、400（`bad_request`）、409（`registered`：登録済みのフォルダー）、
 *   積めなければ502（`{ taskId, enqueued: false }`）
 */
export async function handleExportCreate(
  request: Request,
  userId: number | null,
): Promise<Response> {
  const body = exportTargetCreateSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const db = getDb();
  if ((await findExportTargetByDir(db, body.data.dir)) !== null) {
    return json(409, { error: 'registered' });
  }
  const created = await createSetupTask(
    db,
    userId,
    { kind: 'add-export', target: body.data },
    { enqueue: signalSetupTask },
  );
  return json(created.enqueued ? 202 : 502, { taskId: created.id, enqueued: created.enqueued });
}

/**
 * 書き出し先の設定（名前、対象、中身、ある方で代えるか、フォルダーの形、一時停止）を変える
 *
 * @param request 本文は`exportTargetUpdateSchema`のJSON
 * @param rawId URLの番号
 * @returns 200（`{ saved: true }`）、400（`bad_request`）、404（`not_found`）
 */
export async function handleExportUpdate(request: Request, rawId: string): Promise<Response> {
  const id = parseTargetId(rawId);
  if (id === null) return json(404, { error: 'not_found' });
  const body = exportTargetUpdateSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const updated = await updateExportTarget(getDb(), id, body.data);
  if (updated === null) return json(404, { error: 'not_found' });
  signalReconcile();
  return json(200, { saved: true });
}

/**
 * 書き出し先を削除する（記録も消える。バックアップ先のファイルと目印は残る）
 *
 * @param rawId URLの番号
 * @returns 200（`{ deleted: true }`）、404（`not_found`）
 */
export async function handleExportDelete(rawId: string): Promise<Response> {
  const id = parseTargetId(rawId);
  if (id === null) return json(404, { error: 'not_found' });
  if (!(await deleteExportTarget(getDb(), id))) return json(404, { error: 'not_found' });
  signalReconcile();
  return json(200, { deleted: true });
}

/**
 * 失敗した番組を待ちに戻し、もう一度コピーする（管理コマンドの`export redo`のうち、失敗した行のみ）
 *
 * @param rawId URLの番号
 * @returns 200（`{ count }`：待ちに戻した本数）、404（`not_found`）
 */
export async function handleExportRetry(rawId: string): Promise<Response> {
  const id = parseTargetId(rawId);
  if (id === null) return json(404, { error: 'not_found' });
  const db = getDb();
  if ((await getExportTarget(db, id)) === null) return json(404, { error: 'not_found' });
  const mediaIds = await resetExportFiles(db, id, { states: ['failed'], programId: null });
  await removeExportJobs(id, mediaIds);
  signalReconcile();
  return json(200, { count: mediaIds.length });
}
