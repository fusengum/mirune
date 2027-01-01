/**
 * POST・PUT /api/saved-searches：検索の条件の保存と、並べ替え。
 *
 * 呼び出せる人：ユーザーを選択した人（管理者・標準ユーザーとも）。自分の分のみ。
 *
 * @see docs/design/search-browse.md §6
 * @module
 */
import { json, viewerRequired } from '../../../lib/api';
import { getCurrentUser } from '../../../lib/current-user';
import { getDb } from '../../../lib/db';
import { addSavedSearch, reorderSavedSearches } from '../../../lib/saved-searches';

export const dynamic = 'force-dynamic';

/**
 * 検索の条件を保存する（自分の分）
 *
 * @param request 要求（本文は`{ name, query }`）
 * @returns 201 保存した条件。400 `{ error }`（名前か条件が不正、上限）。401 `{ error: 'viewer_required' }`
 */
export async function POST(request: Request): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const body = (await request.json().catch(() => null)) as {
    name?: unknown;
    query?: unknown;
  } | null;
  const query = typeof body?.query === 'string' ? body.query : '';
  const result = await addSavedSearch(getDb(), user.id, body?.name, query);
  if (result.status === 'error') return json(400, { error: result.error });
  return json(201, result.saved);
}

/**
 * よく検索する条件を並べ替える。`ids`は自分のよく検索する条件の番号のすべてを、新しい順に並べたもの
 *
 * @param request 要求（本文は`{ ids: number[] }`）
 * @returns 204 本文なし。400 `{ error }`（`ids`が不正）。401 `{ error: 'viewer_required' }`
 */
export async function PUT(request: Request): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const body = (await request.json().catch(() => null)) as { ids?: unknown } | null;
  const ids = body?.ids;
  if (!Array.isArray(ids) || !ids.every((id) => Number.isSafeInteger(id))) {
    return json(400, { error: 'invalid' });
  }
  const result = await reorderSavedSearches(getDb(), user.id, ids as number[]);
  if (result.status === 'error') return json(400, { error: result.error });
  return new Response(null, { status: 204 });
}
