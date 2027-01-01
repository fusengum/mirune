/**
 * POST /api/viewers/{id}/select：ユーザーを選び、この端末で覚える。
 *
 * 呼び出せる人：ユーザーを選択していなくても呼べる（管理者のみの制限はない）。PINのある人は4桁のPINが必要。
 *
 * @see docs/design/users.md §3〜§5、§20
 * @module
 */
import { handleSelectViewer } from '../../../../../lib/viewers-api';

export const dynamic = 'force-dynamic';

/**
 * ユーザーを選ぶ（PINのある人は4桁が必要）。この端末で覚える
 *
 * @param request 要求（本文は`{ pin? }`）
 * @param context ルートの引数（`params.id`はユーザーの番号）
 * @returns 200 `{ viewer, pinSetupRequired }`（覚えるCookieつき）。401 `{ error: 'wrong_pin' }`。
 * 404 `{ error: 'not_found' }`。429 `{ error: 'too_many_attempts', retryAfterSec }`
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  return handleSelectViewer(request, (await params).id);
}
