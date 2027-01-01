/**
 * POST /api/viewers/{id}/verify：PINが合うかを確かめる。
 *
 * 呼び出せる人：ユーザーを選択していなくても呼べる（管理者のみの制限はない）。
 *
 * @see docs/design/users.md §3〜§5、§20
 * @module
 */
import { handleVerifyPin } from '../../../../../lib/viewers-api';

export const dynamic = 'force-dynamic';

/**
 * PINが合うかの確認（変更と削除の前）
 *
 * @param request 要求（本文は`{ pin }`）
 * @param context ルートの引数（`params.id`はユーザーの番号）
 * @returns 200 `{ ok: true }`。401 `{ error: 'wrong_pin' }`。404 `{ error: 'not_found' }`。
 * 429 `{ error: 'too_many_attempts', retryAfterSec }`
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  return handleVerifyPin(request, (await params).id);
}
