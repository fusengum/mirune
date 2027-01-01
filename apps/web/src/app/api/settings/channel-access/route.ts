/**
 * 有料の局の契約の確認。
 *
 * GET・POST /api/settings/channel-access。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../lib/api';
import { channelAccessSummary, signalChannelAccess } from '../../../../lib/signals';

export const dynamic = 'force-dynamic';

/**
 * 有料の局の最後の確かめの結果を返す（設定「全録の設定」の「契約を確認する」の表示）。
 *
 * @returns 次の応答。
 * - 200 `{ summary }`
 */
export async function GET(): Promise<Response> {
  return json(200, { summary: await channelAccessSummary() });
}

/**
 * 確かめを頼む。重なった依頼は1つにまとめる。結果は数分後にGETで読む。
 *
 * @returns 次の応答。
 * - 202 `{ queued: true }`
 * - 502 `{ error: 'not_queued' }`（依頼を置けなかった）
 */
export async function POST(): Promise<Response> {
  try {
    await signalChannelAccess();
  } catch {
    return json(502, { error: 'not_queued' });
  }
  return json(202, { queued: true });
}
