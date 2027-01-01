/**
 * POST /api/viewers：ユーザーを足す。
 *
 * 呼び出せる人：最初の1人（ユーザーが0人のとき）は誰でも。2人目からは管理者のみ（`denyUnlessAdmin`）。
 *
 * @see docs/design/users.md §3〜§5、§20
 * @module
 */
import { handleCreateViewer } from '../../../lib/viewers-api';

export const dynamic = 'force-dynamic';

/**
 * ユーザーを足す（最初の人、設定の「ユーザーを追加」）
 *
 * @param request 要求（本文は`{ name, color, pin?, role? }`）
 * @returns 201 `{ viewer }`（最初の人などは覚えのCookieつき）。400 `{ error }`。
 * 401・403 管理者のみ（`{ error }`）。409 `{ error: 'limit' }`
 */
export function POST(request: Request): Promise<Response> {
  return handleCreateViewer(request);
}
