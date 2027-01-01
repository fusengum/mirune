/**
 * 通知の設定。
 *
 * GET・PUT /api/settings/notify。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import {
  loadNotifySettings,
  notifySaveSchema,
  saveNotifySettings,
} from '../../../../lib/settings-notify';

export const dynamic = 'force-dynamic';

/**
 * 通知の設定を返す。Webhookの値は返さない（設定済みかどうかのみ）。
 *
 * @returns 次の応答。
 * - 200 `loadNotifySettings()`の値
 */
export async function GET(): Promise<Response> {
  return json(200, await loadNotifySettings(getDb()));
}

/**
 * Webhookを設定・解除する。DiscordのURLのみ受け付ける。値はログにも応答にも出さない。
 *
 * @returns 次の応答。
 * - 200 `{ configured }`
 * - 400 `{ error: 'bad_request' }`（本文が不正）
 * - 400 `{ error }`（Webhookの決まりに外れる）
 */
export async function PUT(request: Request): Promise<Response> {
  const body = notifySaveSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const result = await saveNotifySettings(getDb(), body.data);
  if (!result.ok) return json(400, { error: result.error });
  return json(200, { configured: result.configured });
}
