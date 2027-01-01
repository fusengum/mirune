/**
 * POST /api/viewers/forget：この端末が覚えたユーザーを忘れる。
 *
 * 呼び出せる人：ユーザーを選択していなくても呼べる（管理者のみの制限はない）。
 *
 * @see docs/design/users.md §3〜§5、§20
 * @module
 */
import { handleForgetViewer } from '../../../../lib/viewers-api';

export const dynamic = 'force-dynamic';

/**
 * この端末が覚えた人を忘れる（「ユーザーを切り替える」）
 *
 * @param request 要求（HTTPSかの判定に使う）
 * @returns 200 `{ ok: true }`（覚えのCookieを消す見出しつき）
 */
export function POST(request: Request): Response {
  return handleForgetViewer(request);
}
