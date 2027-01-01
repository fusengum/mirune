/**
 * 変換の設定の読み出し。
 *
 * GET /api/settings/encoding。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { loadEncodingSettings } from '../../../../lib/settings-encoding';

export const dynamic = 'force-dynamic';

/**
 * 変換の設定（ワーカー、見積もり、プロファイル）を返す。
 *
 * @returns 次の応答。
 * - 200 `loadEncodingSettings()`の値
 */
export async function GET(): Promise<Response> {
  return json(200, await loadEncodingSettings(getDb()));
}
