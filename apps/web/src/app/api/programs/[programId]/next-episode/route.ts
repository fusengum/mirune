/**
 * GET /api/programs/{programId}/next-episode。見終わった番組の次の回を返す。
 *
 * 呼び出せる人：標準ユーザーを含む、ユーザーを選択した利用者（読み取りのみ）。
 *
 * @see docs/design/series-playthrough.md §9
 * @module
 */
import { getCurrentUser } from '../../../../../lib/current-user';
import { json, viewerRequired } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import { parseProgramId } from '../../../../../lib/keeps';
import { getNextEpisode } from '../../../../../lib/series';

export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ programId: string }>;
}

/**
 * 見終わった番組の次の回と、「次の回を自動で再生する」の設定。読むだけ
 *
 * @returns 200 `{ autoNext, next }`（`next`は次の回。なければnull。`startAt`はISO 8601）、400
 *   `{ error: 'bad_request' }`（番組の番号の形が違う）、401 `{ error: 'viewer_required' }`、404
 *   `{ error: 'not_found' }`
 */
export async function GET(_request: Request, { params }: Context): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const programId = parseProgramId((await params).programId);
  if (programId === null) return json(400, { error: 'bad_request' });
  const result = await getNextEpisode(getDb(), { programId, userId: user.id });
  if (result === null) return json(404, { error: 'not_found' });
  return json(200, {
    autoNext: result.autoNext,
    next:
      result.next === null ? null : { ...result.next, startAt: result.next.startAt.toISOString() },
  });
}
