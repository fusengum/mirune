/**
 * PATCH・DELETE /api/viewers/{id}：ユーザーの名前・色・PIN・役割の変更と、削除。
 *
 * 呼び出せる人：PATCHは本人（自分の名前・色・PIN。PINがあれば今のPINが必要）と管理者。役割の変更とほかの人の変更は管理者のみ（`denyUnlessAdmin`）。DELETEは管理者のみ。
 *
 * @see docs/design/users.md §3〜§5、§20
 * @module
 */
import { handleDeleteViewer, handleUpdateViewer } from '../../../../lib/viewers-api';

export const dynamic = 'force-dynamic';

/**
 * ユーザーの名前・色・PIN・役割を変える
 *
 * @param request 要求（本文は`{ name?, color?, pin?, role?, currentPin? }`）
 * @param context ルートの引数（`params.id`はユーザーの番号）
 * @returns 200 `{ viewer }`（本人が変えたときは新しい覚えのCookieつき）。400 `{ error }`。
 * 401 `{ error: 'wrong_pin' }`・`{ error: 'viewer_required' }`。403 管理者のみ（`{ error }`）。404 `{ error: 'not_found' }`。
 * 409 `{ error: 'last_admin' }`。429 `{ error: 'too_many_attempts', retryAfterSec }`
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  return handleUpdateViewer(request, (await params).id);
}

/**
 * ユーザーを消す（残した番組とキャプチャは、共通に移動するか、一緒に消す）
 *
 * @param request 要求（本文は`{ how: 'move' | 'delete' }`）
 * @param context ルートの引数（`params.id`はユーザーの番号）
 * @returns 200 `{ ok: true }`。400 `{ error: 'bad_request' }`。401・403 管理者のみ（`{ error }`）。
 * 404 `{ error: 'not_found' }`。409 `{ error: 'last' }`・`{ error: 'last_admin' }`
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  return handleDeleteViewer(request, (await params).id);
}
