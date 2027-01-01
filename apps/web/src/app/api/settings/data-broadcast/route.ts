/**
 * データ放送を残すかの設定。
 *
 * GET・PUT /api/settings/data-broadcast。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import {
  dataBroadcastSaveSchema,
  loadKeepDataBroadcast,
  saveKeepDataBroadcast,
} from '../../../../lib/settings-data-broadcast';

export const dynamic = 'force-dynamic';

/**
 * 変換済みの番組にデータ放送を残すかを返す。
 *
 * @returns 次の応答。
 * - 200 `{ keep }`
 */
export async function GET(): Promise<Response> {
  return json(200, { keep: await loadKeepDataBroadcast(getDb()) });
}

/**
 * 保存する。これから変換する番組に効く（変換済みの番組は作り直さない）。
 *
 * @returns 次の応答。
 * - 200 `{ keep }`（保存した値）
 * - 400 `{ error: 'bad_request' }`（本文が不正）
 */
export async function PUT(request: Request): Promise<Response> {
  const body = dataBroadcastSaveSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  return json(200, { keep: await saveKeepDataBroadcast(getDb(), body.data.keep) });
}
