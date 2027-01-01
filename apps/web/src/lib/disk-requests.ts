/**
 * 画面からのディスクの追加の依頼の処理（設定「保存先と自動削除」のウィザード）。
 *
 * 一覧・フォーマット・マウントは`setup_tasks`に行を作るのみで、guardが数秒ごとに取得して実行する（キューに積まない）。
 * マウントのあとの登録は、guardの結果のパスで従来の保存先の確認（probe-storage。マウントを前提にする）を頼む。
 * 呼び出せるのは管理者のみ（`/api/settings/`配下。`proxy.ts`が標準ユーザーに403で返す）。
 *
 * @see docs/design/disk-wizard.md §3.1・§5・§6
 * @module
 */
import { readFile } from 'node:fs/promises';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { type Database, setupTasks } from '@mirune/shared/db';
import { diskFsUuidSchema, diskKeySchema, diskPurposeSchema } from '@mirune/shared/domain';
import { z } from 'zod';
import { json } from './api';
import { getDb } from './db';
import { createSetupTask, loadSetupTask } from './setup';
import { signalSetupTask } from './signals';

/** guardの作業は積まない（guardが`setup_tasks`を読む）。`createSetupTask`の依頼先 */
const viaGuard = { enqueue: () => Promise.resolve() };

/** フォーマットの依頼の本文 */
export const diskFormatSchema = z.object({
  diskKey: diskKeySchema,
  purpose: diskPurposeSchema,
  confirmModel: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[^\p{Cc}]+$/u),
});

/** マウントの依頼の本文 */
export const diskMountSchema = z.object({
  diskKey: diskKeySchema,
  purpose: diskPurposeSchema,
  fsUuid: diskFsUuidSchema,
});

/** 登録の依頼の本文。`taskId`は終わったフォーマットかマウントの作業 */
export const diskRegisterSchema = z.object({ taskId: z.number().int().positive() });

/**
 * フォーマットかマウントの作業が、待ちか実行中にあるか
 *
 * @param db DB
 * @returns あればtrue
 */
async function hasActiveDiskWork(db: Database): Promise<boolean> {
  const rows = await db
    .select({ id: setupTasks.id })
    .from(setupTasks)
    .where(
      and(
        inArray(setupTasks.kind, ['disk-format', 'disk-mount']),
        inArray(setupTasks.status, ['queued', 'running']),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * このマシンのディスクの一覧を頼む。結果は作業（`/api/setup/tasks/{id}`）を読む。
 *
 * @param userId 頼んだユーザーのID
 * @returns 202（`{ taskId }`）
 */
export async function handleDiskList(userId: number | null): Promise<Response> {
  const created = await createSetupTask(getDb(), userId, { kind: 'disk-list' }, viaGuard);
  return json(202, { taskId: created.id });
}

/**
 * 空のディスクのフォーマットとマウントを頼む。
 *
 * @param request 依頼（本文は`diskFormatSchema`のJSON）
 * @param userId 頼んだユーザーのID
 * @returns 202（`{ taskId }`）、400（`bad_request`）、409（`busy`：ほかのディスクの作業が終わっていない）
 */
export async function handleDiskFormat(request: Request, userId: number | null): Promise<Response> {
  const body = diskFormatSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const db = getDb();
  if (await hasActiveDiskWork(db)) return json(409, { error: 'busy' });
  const created = await createSetupTask(
    db,
    userId,
    { kind: 'disk-format', ...body.data },
    viaGuard,
  );
  return json(202, { taskId: created.id });
}

/**
 * フォーマット済みで未使用のファイルシステムのマウントを頼む（中身は削除しない）。
 *
 * @param request 依頼（本文は`diskMountSchema`のJSON）
 * @param userId 頼んだユーザーのID
 * @returns 202（`{ taskId }`）、400（`bad_request`）、409（`busy`）
 */
export async function handleDiskMount(request: Request, userId: number | null): Promise<Response> {
  const body = diskMountSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const db = getDb();
  if (await hasActiveDiskWork(db)) return json(409, { error: 'busy' });
  const created = await createSetupTask(db, userId, { kind: 'disk-mount', ...body.data }, viaGuard);
  return json(202, { taskId: created.id });
}

/**
 * マウントの済んだディスクの、保存先の確認を頼む。パスと用途は、guardが書いた作業の結果と入力から取る
 * （画面から受け取らない）。確認が済んだら、画面は従来の保存先の登録（`POST /api/settings/machines/storages`）を呼ぶ。
 *
 * @param request 依頼（本文は`diskRegisterSchema`のJSON）
 * @param userId 頼んだユーザーのID
 * @returns 202（`{ taskId, kind, path }`。taskIdは確認の作業）、400（`bad_request`）、
 *   404（`not_found`：終わったフォーマット・マウントの作業がない）、502（確認を積めなかった）
 */
export async function handleDiskRegister(
  request: Request,
  userId: number | null,
): Promise<Response> {
  const body = diskRegisterSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const db = getDb();
  const task = await loadSetupTask(db, body.data.taskId);
  const result = task?.result;
  if (
    task?.status !== 'done' ||
    result === null ||
    result === undefined ||
    (result.kind !== 'disk-format' && result.kind !== 'disk-mount')
  ) {
    return json(404, { error: 'not_found' });
  }
  const [row] = await db
    .select({ params: setupTasks.params })
    .from(setupTasks)
    .where(eq(setupTasks.id, body.data.taskId));
  const purpose = diskPurposeSchema.safeParse((row?.params as { purpose?: unknown }).purpose);
  if (!purpose.success) return json(404, { error: 'not_found' });
  const created = await createSetupTask(
    db,
    userId,
    {
      kind: 'probe-storage',
      storageKind: purpose.data,
      path: result.containerPath,
      mountExpected: true,
    },
    { enqueue: signalSetupTask },
  );
  return json(created.enqueued ? 202 : 502, {
    taskId: created.id,
    kind: purpose.data,
    path: result.containerPath,
  });
}

/**
 * 録画サーバーがWindowsのWSL2の中で動作しているか。コンテナはホストのカーネルを共用するので、
 * カーネルの版の文字列（`/proc/version`）で判断する。画面は、ウィザードの代わりにWindowsのインストーラーを案内する
 *
 * @param versionPath カーネルの版のファイル（試験で差し替える）
 * @returns WSL2ならtrue。読めなければfalse
 */
export async function isWslServer(versionPath = '/proc/version'): Promise<boolean> {
  const text = await readFile(versionPath, 'utf8').catch(() => '');
  return /microsoft/i.test(text);
}

/**
 * 待ちか実行中のフォーマット・マウントの作業（ウィザードを開き直したときに、状態を表示するため）
 *
 * @param db DB
 * @returns 作業のIDと用途。なければnull
 */
export async function loadActiveDiskTask(
  db: Database,
): Promise<{ taskId: number; purpose: 'ring' | 'archive' } | null> {
  const [row] = await db
    .select({ id: setupTasks.id, params: setupTasks.params })
    .from(setupTasks)
    .where(
      and(
        inArray(setupTasks.kind, ['disk-format', 'disk-mount']),
        inArray(setupTasks.status, ['queued', 'running']),
      ),
    )
    .orderBy(desc(setupTasks.id))
    .limit(1);
  if (row === undefined) return null;
  const purpose = diskPurposeSchema.safeParse((row.params as { purpose?: unknown }).purpose);
  return purpose.success ? { taskId: row.id, purpose: purpose.data } : null;
}
