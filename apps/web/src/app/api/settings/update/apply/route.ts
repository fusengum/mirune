/**
 * 画面からの更新の実行。
 *
 * POST /api/settings/update/apply（実行の作業を作る）、GET /api/settings/update/apply（実行の進み具合と結果）。
 * 呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す。別のサイトからの要求も拒否する）。
 *
 * @see docs/design/release-update.md §7.2・§7.4・§7.5
 * @module
 */
import type { NextRequest } from 'next/server';
import { getActorId } from '../../../../../lib/current-user';
import { handleUpdateApply, handleUpdateTaskGet } from '../../../../../lib/update-requests';

export const dynamic = 'force-dynamic';

/**
 * 更新の実行を頼む。全録の再作成は、`includeRecording: true`と確認のチェックがあるときのみ含める。
 *
 * @returns 次の応答。
 * - `handleUpdateApply()`が返す応答（202で作業の番号、400、409）
 */
export async function POST(request: Request): Promise<Response> {
  return handleUpdateApply(request, await getActorId());
}

/**
 * 実行の作業（`?id=`。なければ最後の実行）の進み具合と結果。
 *
 * @returns 次の応答。
 * - 200 作業（`UpdateTaskView`）
 * - 404 `{ error: 'not_found' }`
 */
export async function GET(request: NextRequest): Promise<Response> {
  return handleUpdateTaskGet(request.nextUrl.searchParams.get('id'), [
    'update-apply',
    'update-rollback',
  ]);
}
