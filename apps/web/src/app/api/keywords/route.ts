/**
 * POST /api/keywords：「気になるキーワード」を追加する。
 *
 * 呼び出せる人：ユーザーを選択した人（管理者・標準ユーザーとも）。ユーザーごとに分かれる。
 *
 * @see docs/design/recommendations.md §9.1
 * @module
 */
import { json, viewerRequired } from '../../../lib/api';
import { getCurrentUser } from '../../../lib/current-user';
import { getDb } from '../../../lib/db';
import { addKeyword } from '../../../lib/user-keywords';

export const dynamic = 'force-dynamic';

/**
 * 「気になるキーワード」を追加する（ユーザーごと）
 *
 * @param request 要求（本文は`{ keyword }`）
 * @returns 201 追加したキーワード。400 `{ error }`（内容が不正、上限）。401 `{ error: 'viewer_required' }`。404 `{ error: 'not_found' }`
 */
export async function POST(request: Request): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const body = (await request.json().catch(() => null)) as { keyword?: unknown } | null;
  const result = await addKeyword(getDb(), user.id, body?.keyword);
  if (result.status === 'error') {
    return json(result.error === 'not_found' ? 404 : 400, { error: result.error });
  }
  return json(201, result.keyword);
}
