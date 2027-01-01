/**
 * PUT・DELETE /api/programs/{programId}/watched。番組を視聴済みにする・未視聴に戻す。
 *
 * 呼び出せる人：標準ユーザーを含む、ユーザーを選択した利用者（自分の分のみ変更する）。
 *
 * @module
 */
import { getCurrentUser } from '../../../../../lib/current-user';
import { json, viewerRequired } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import { parseProgramId } from '../../../../../lib/keeps';
import { setWatched } from '../../../../../lib/watch-states';

export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ programId: string }>;
}

async function mark(params: Context['params'], watched: boolean): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const programId = parseProgramId((await params).programId);
  if (programId === null) return json(400, { error: 'bad_request' });
  if ((await setWatched(getDb(), user.id, programId, watched)) === 'not_found') {
    return json(404, { error: 'not_found' });
  }
  return json(200, { watched });
}

/**
 * 視聴済みにする（何度呼んでも同じ）
 *
 * @returns 200 `{ watched: true }`、400 `{ error: 'bad_request' }`（番組の番号の形が違う）、401
 *   `{ error: 'viewer_required' }`、404 `{ error: 'not_found' }`
 */
export function PUT(_request: Request, { params }: Context): Promise<Response> {
  return mark(params, true);
}

/**
 * 未視聴に戻す（続きの位置も0に戻す。何度呼んでも同じ）
 *
 * @returns 200 `{ watched: false }`、400 `{ error: 'bad_request' }`（番組の番号の形が違う）、401
 *   `{ error: 'viewer_required' }`、404 `{ error: 'not_found' }`
 */
export function DELETE(_request: Request, { params }: Context): Promise<Response> {
  return mark(params, false);
}
