/**
 * 画面からの元のバージョンへの復元。
 *
 * POST /api/settings/update/rollback（復元の作業を作る）。進み具合と結果は、実行と同じ
 * GET /api/settings/update/apply?id= で読む。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を
 * 標準ユーザーに403で返す。別のサイトからの要求も拒否する）。
 *
 * @see docs/design/release-update.md §7.5・§8.2
 * @module
 */
import { getActorId } from '../../../../../lib/current-user';
import { handleUpdateRollback } from '../../../../../lib/update-requests';

export const dynamic = 'force-dynamic';

/**
 * 元のバージョンへの復元を頼む。データベースを戻すのは、記録が必要としていて、確認のチェックがあるときのみ。
 *
 * @param request - 依頼（本文は`{ restoreDatabase, databaseConfirmed?, waitConvert? }`のJSON）
 * @returns 次の応答。
 * - `handleUpdateRollback()`が返す応答（202で作業の番号、400、409）
 */
export async function POST(request: Request): Promise<Response> {
  return handleUpdateRollback(request, await getActorId());
}
