/**
 * PATCH・DELETE /api/saved-searches/{id}：よく検索する条件の名前の変更と削除。
 *
 * 呼び出せる人：ユーザーを選択した人（管理者・標準ユーザーとも）。自分の分のみ。
 *
 * @see docs/design/search-browse.md §6
 * @module
 */
import { json, viewerRequired } from '../../../../lib/api';
import { getCurrentUser } from '../../../../lib/current-user';
import { getDb } from '../../../../lib/db';
import { parseProgramId } from '../../../../lib/keeps';
import { removeSavedSearch, renameSavedSearch } from '../../../../lib/saved-searches';

export const dynamic = 'force-dynamic';

/** ルートの引数 */
interface Context {
  params: Promise<{ id: string }>;
}

/**
 * よく検索する条件の名前を変える
 *
 * @param request 要求（本文は`{ name }`）
 * @param context ルートの引数（`params.id`は条件の番号）
 * @returns 200 変更後の条件。400 `{ error }`（番号か名前が不正）。401 `{ error: 'viewer_required' }`。404 `{ error: 'not_found' }`
 */
export async function PATCH(request: Request, { params }: Context): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const id = parseProgramId((await params).id);
  if (id === null) return json(400, { error: 'invalid' });
  const body = (await request.json().catch(() => null)) as { name?: unknown } | null;
  const result = await renameSavedSearch(getDb(), user.id, id, body?.name);
  if (result.status === 'error') {
    return json(result.error === 'not_found' ? 404 : 400, { error: result.error });
  }
  return json(200, result.saved);
}

/**
 * よく検索する条件を消す。自分の分にない番号は404
 *
 * @param _request 要求（使わない）
 * @param context ルートの引数（`params.id`は条件の番号）
 * @returns 204 本文なし。400 `{ error: 'invalid' }`。401 `{ error: 'viewer_required' }`。404 `{ error }`
 */
export async function DELETE(_request: Request, { params }: Context): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const id = parseProgramId((await params).id);
  if (id === null) return json(400, { error: 'invalid' });
  const result = await removeSavedSearch(getDb(), user.id, id);
  if (result.status === 'error') return json(404, { error: result.error });
  return new Response(null, { status: 204 });
}
