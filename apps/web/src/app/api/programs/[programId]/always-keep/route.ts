/**
 * PUT・DELETE /api/programs/{programId}/always-keep。番組のシリーズの「毎回残す」を付ける・外す。
 *
 * 呼び出せる人：標準ユーザーを含む、ユーザーを選択した利用者（自分の分のみ変更する）。
 *
 * @module
 */
import { getCurrentUser } from '../../../../../lib/current-user';
import { json, viewerRequired } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import { parseProgramId } from '../../../../../lib/keeps';
import { disableAlwaysKeepOfProgram, enableAlwaysKeep } from '../../../../../lib/series';

export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ programId: string }>;
}

/**
 * 番組のシリーズに「毎回残す」を付ける（人ごと）。付いていれば何も変えない
 *
 * @returns 200 `{ alwaysKeep: true, seriesId, name }`、400
 *   `{ error: 'bad_request' }`（番組の番号の形が違う）、401 `{ error: 'viewer_required' }`、404
 *   `{ error: 'not_found' }`、409 `{ error: 'no_series' }`（番組がシリーズに属さない）、500
 *   `{ error: 'failed' }`
 */
export async function PUT(request: Request, { params }: Context): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const programId = parseProgramId((await params).programId);
  if (programId === null) return json(400, { error: 'bad_request' });

  const result = await enableAlwaysKeep(getDb(), programId, user.id);
  if (result.status === 'not_found') return json(404, { error: 'not_found' });
  if (result.status === 'no_series') return json(409, { error: 'no_series' });
  if (result.status !== 'on') return json(500, { error: 'failed' });
  return json(200, { alwaysKeep: true, seriesId: result.seriesId, name: result.name });
}

/**
 * 番組のシリーズの「毎回残す」を外す。付いていなくても成功にする。残した番組はそのまま残る
 *
 * @returns 200 `{ alwaysKeep: false }`、400 `{ error: 'bad_request' }`（番組の番号の形が違う）、
 *   401 `{ error: 'viewer_required' }`、404 `{ error: 'not_found' }`
 */
export async function DELETE(request: Request, { params }: Context): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const programId = parseProgramId((await params).programId);
  if (programId === null) return json(400, { error: 'bad_request' });

  const result = await disableAlwaysKeepOfProgram(getDb(), programId, user.id);
  if (result.status === 'not_found') return json(404, { error: 'not_found' });
  return json(200, { alwaysKeep: false });
}
