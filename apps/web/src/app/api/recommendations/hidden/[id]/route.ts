/**
 * DELETE /api/recommendations/hidden/{id}：「おすすめに出さない」を外して、おすすめに戻す。
 *
 * 呼び出せる人：${U}。
 * @module
 */
import { computeRecommendations, unhideRecommendation } from '@mirune/shared/db';
import { json, viewerRequired } from '../../../../../lib/api';
import { getCurrentUser } from '../../../../../lib/current-user';
import { getDb } from '../../../../../lib/db';
import { parseProgramId } from '../../../../../lib/keeps';

export const dynamic = 'force-dynamic';

/**
 * おすすめに戻す。なくても成功にする（おすすめは作り直す）
 *
 * @param _request 要求（使わない）
 * @param context ルートの引数（`params.id`は番組のシリーズの番号）
 * @returns 200 `{ restored: true }`。400 `{ error: 'bad_request' }`。401 `{ error: 'viewer_required' }`
 */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const id = parseProgramId((await params).id);
  if (id === null) return json(400, { error: 'bad_request' });
  const db = getDb();
  await unhideRecommendation(db, user.id, id);
  await computeRecommendations(db, user.id, new Date());
  return json(200, { restored: true });
}
