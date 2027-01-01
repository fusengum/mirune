/**
 * 画面からの更新の見込み。
 *
 * POST /api/settings/update/plan（見込みの作業を作る）、GET /api/settings/update/plan（見込みの進み具合と結果）。
 * 呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す。別のサイトからの要求も拒否する）。
 *
 * @see docs/design/release-update.md §7.2・§7.5
 * @module
 */
import type { NextRequest } from 'next/server';
import { getActorId } from '../../../../../lib/current-user';
import { handleUpdatePlan, handleUpdateTaskGet } from '../../../../../lib/update-requests';

export const dynamic = 'force-dynamic';

/**
 * 見込みを頼む。guardが取得し、取得と照合のあと、何も置き換えずに見込みを作る。
 *
 * @returns 次の応答。
 * - `handleUpdatePlan()`が返す応答（202で作業の番号、400、409）
 */
export async function POST(request: Request): Promise<Response> {
  return handleUpdatePlan(request, await getActorId());
}

/**
 * 見込みの作業（`?id=`。なければ最後の見込み）の進み具合と結果。
 *
 * @returns 次の応答。
 * - 200 作業（`UpdateTaskView`）
 * - 404 `{ error: 'not_found' }`
 */
export async function GET(request: NextRequest): Promise<Response> {
  return handleUpdateTaskGet(request.nextUrl.searchParams.get('id'), ['update-plan']);
}
