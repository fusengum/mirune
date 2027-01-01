/**
 * GET /api/status/summary。全録の状態の要約を返す。
 *
 * 呼び出せる人：ユーザーの選択を要しない（ユーザーを選んでいれば、その人が確認済みの異常を除く）。
 *
 * @module
 */
import { getCurrentUser } from '../../../../lib/current-user';
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { loadViewerStatus, sharedHomeStatus } from '../../../../lib/home';

export const dynamic = 'force-dynamic';

/**
 * 全録の状態の要約（ヘッダーのアイコンが定期的に引く。集計は短い間まとめて使う）。
 * 確認済みの異常は除く。ユーザーを選んでいなくても返す
 *
 * @returns 200 全録の状態の要約
 */
export async function GET(): Promise<Response> {
  const user = await getCurrentUser();
  return json(200, await loadViewerStatus(getDb(), user?.id ?? null, sharedHomeStatus));
}
