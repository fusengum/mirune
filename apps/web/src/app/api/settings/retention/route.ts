/**
 * 自動削除とバックアップの設定。
 *
 * GET・PUT /api/settings/retention。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { getEnv } from '../../../../lib/env';
import {
  listRecentBackups,
  loadDetachedRings,
  loadRetentionSettings,
  retentionSaveSchema,
  saveRetentionSettings,
} from '../../../../lib/settings-retention';

export const dynamic = 'force-dynamic';

/**
 * 自動削除とバックアップの設定、直近のバックアップ、全録から外した局のDR（放送画質）を返す。
 *
 * @returns 次の応答。
 * - 200 `{ settings, backups, detached }`
 */
export async function GET(): Promise<Response> {
  const db = getDb();
  const [settings, backups, detached] = await Promise.all([
    loadRetentionSettings(db),
    listRecentBackups(getEnv().MIRUNE_BACKUP_DIR),
    loadDetachedRings(db),
  ]);
  return json(200, { settings, backups, detached });
}

/**
 * 保存する。時刻は録画サーバーの次の起動から使われる。
 *
 * @returns 次の応答。
 * - 200 `{ saved: true }`
 * - 400 `{ error: 'bad_request' }`（本文が不正）
 */
export async function PUT(request: Request): Promise<Response> {
  const body = retentionSaveSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  await saveRetentionSettings(getDb(), body.data);
  return json(200, { saved: true });
}
