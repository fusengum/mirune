/**
 * 「Miruneの更新」の画面の状態。
 *
 * GET /api/settings/update。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @see docs/design/release-update.md §7.5
 * @module
 */
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { loadReleaseStatus } from '../../../../lib/release-status';
import { loadUpdateState } from '../../../../lib/update-requests';

export const dynamic = 'force-dynamic';

/**
 * 現在のバージョンと、最後の確認の結果、画面からの更新の状態を返す。取得元の名前とトークンは返さない。
 *
 * @returns 200 `loadReleaseStatus()`の値に、`update`（`loadUpdateState()`の値）を加えたもの
 */
export async function GET(): Promise<Response> {
  const db = getDb();
  const [status, update] = await Promise.all([loadReleaseStatus(db), loadUpdateState(db)]);
  return json(200, { ...status, update });
}
