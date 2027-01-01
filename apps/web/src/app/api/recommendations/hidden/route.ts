/**
 * POST /api/recommendations/hidden：番組のシリーズを「おすすめに出さない」にする。
 *
 * 呼び出せる人：ユーザーを選択した人（管理者・標準ユーザーとも）。
 *
 * @see docs/design/recommendations.md §9.2
 * @module
 */
import { computeRecommendations, hideRecommendation } from '@mirune/shared/db';
import { json, viewerRequired } from '../../../../lib/api';
import { getCurrentUser } from '../../../../lib/current-user';
import { getDb } from '../../../../lib/db';
import { parseProgramId } from '../../../../lib/keeps';

export const dynamic = 'force-dynamic';

/**
 * 番組のシリーズを「おすすめに出さない」にする。外したあと、おすすめを作り直す
 * （押した直後の画面と次に開いたときの両方で消えるように）。すでに外していれば、その行を返す
 *
 * @param request 要求（本文は`{ programId: number }`）
 * @returns 201 `{ id, name }`（外したシリーズ）。400 `{ error: 'bad_request' }`。
 * 401 `{ error: 'viewer_required' }`。404 `{ error: 'not_found' }`（番組がない）
 */
export async function POST(request: Request): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const body = (await request.json().catch(() => null)) as { programId?: unknown } | null;
  const programId = parseProgramId(
    typeof body?.programId === 'number' ? String(body.programId) : '',
  );
  if (programId === null) return json(400, { error: 'bad_request' });
  const db = getDb();
  const hidden = await hideRecommendation(db, user.id, programId);
  if (hidden === null) return json(404, { error: 'not_found' });
  await computeRecommendations(db, user.id, new Date());
  return json(201, { id: hidden.id, name: hidden.name });
}
