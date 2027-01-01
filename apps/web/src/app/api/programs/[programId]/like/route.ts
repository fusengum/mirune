/**
 * PUT・DELETE /api/programs/{programId}/like。番組に「スキ」を付ける・外す。
 *
 * 呼び出せる人：標準ユーザーを含む、ユーザーを選択した利用者（自分の分のみ変更する）。
 *
 * @see docs/design/recommendations.md §13
 * @module
 */
import { computeRecommendations, likeProgram, unlikeProgram } from '@mirune/shared/db';
import { getCurrentUser } from '../../../../../lib/current-user';
import { json, viewerRequired } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import { parseProgramId } from '../../../../../lib/keeps';

export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ programId: string }>;
}

/**
 * スキを付ける（自分の分）。すでに付けていれば何も変えない。
 * 付けたあと、おすすめを作り直す（「おすすめに出さない」と同じ。
 * 押した直後の画面と次に開いたときの両方に効くように）
 *
 * @returns 200 `{ liked: true }`、400 `{ error: 'bad_request' }`（番組の番号の形が違う）、401
 *   `{ error: 'viewer_required' }`、404 `{ error: 'not_found' }`
 */
export async function PUT(_request: Request, { params }: Context): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const programId = parseProgramId((await params).programId);
  if (programId === null) return json(400, { error: 'bad_request' });
  const db = getDb();
  if (!(await likeProgram(db, user.id, programId))) return json(404, { error: 'not_found' });
  await computeRecommendations(db, user.id, new Date());
  return json(200, { liked: true });
}

/**
 * スキを外す（外した記録は残る）。付けていなくても成功にする（何度呼んでも同じ）
 *
 * @returns 200 `{ liked: false }`、400 `{ error: 'bad_request' }`（番組の番号の形が違う）、401
 *   `{ error: 'viewer_required' }`
 */
export async function DELETE(_request: Request, { params }: Context): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const programId = parseProgramId((await params).programId);
  if (programId === null) return json(400, { error: 'bad_request' });
  const db = getDb();
  await unlikeProgram(db, user.id, programId);
  await computeRecommendations(db, user.id, new Date());
  return json(200, { liked: false });
}
