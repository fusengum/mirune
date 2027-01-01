/**
 * PATCH・DELETE /api/keywords/{id}：「気になるキーワード」を変更・削除する。
 *
 * 呼び出せる人：ユーザーを選択した人（管理者・標準ユーザーとも）。自分のキーワードのみ。
 *
 * @see docs/design/recommendations.md §9.1
 * @module
 */
import { json, viewerRequired } from '../../../../lib/api';
import { getCurrentUser } from '../../../../lib/current-user';
import { getDb } from '../../../../lib/db';
import { parseProgramId } from '../../../../lib/keeps';
import { deleteKeyword, updateKeyword } from '../../../../lib/user-keywords';

export const dynamic = 'force-dynamic';

/** ルートの引数 */
interface Context {
  params: Promise<{ id: string }>;
}

/**
 * キーワードを変更する
 *
 * @param request 要求（本文は`{ keyword }`）
 * @param context ルートの引数（`params.id`はキーワードの番号）
 * @returns 200 変更後のキーワード。400 `{ error }`（番号か内容が不正）。401 `{ error: 'viewer_required' }`。404 `{ error: 'not_found' }`
 */
export async function PATCH(request: Request, { params }: Context): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const id = parseProgramId((await params).id);
  if (id === null) return json(400, { error: 'bad_request' });
  const body = (await request.json().catch(() => null)) as { keyword?: unknown } | null;
  const result = await updateKeyword(getDb(), user.id, id, body?.keyword);
  if (result.status === 'error') {
    return json(result.error === 'not_found' ? 404 : 400, { error: result.error });
  }
  return json(200, result.keyword);
}

/**
 * キーワードを削除する。なくても成功にする
 *
 * @param _request 要求（使わない）
 * @param context ルートの引数（`params.id`はキーワードの番号）
 * @returns 200 `{ deleted: true }`。400 `{ error: 'bad_request' }`。401 `{ error: 'viewer_required' }`
 */
export async function DELETE(_request: Request, { params }: Context): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const id = parseProgramId((await params).id);
  if (id === null) return json(400, { error: 'bad_request' });
  await deleteKeyword(getDb(), user.id, id);
  return json(200, { deleted: true });
}
