/**
 * 局ごとのCMスキップの状態。
 *
 * GET /api/settings/cm-skip。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../lib/api';
import { listCmSkipChannels } from '../../../../lib/cm-skip';
import { getDb } from '../../../../lib/db';

export const dynamic = 'force-dynamic';

/**
 * 全録する局ごとのCMスキップの状態（使用中・作業中・前のロゴ）を返す。
 *
 * @returns 次の応答。
 * - 200 `{ channels }`
 */
export async function GET(): Promise<Response> {
  return json(200, { channels: await listCmSkipChannels(getDb()) });
}
