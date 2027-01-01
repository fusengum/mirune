/**
 * DELETE /api/series/{seriesId}/always-keep：シリーズの「毎回残す」を外す。
 *
 * 呼び出せる人：ユーザーを選択した人（管理者・標準ユーザーとも）。自分の分のみ。
 * @module
 */
import { getCurrentUser } from '../../../../../lib/current-user';
import { json, viewerRequired } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import { parseProgramId } from '../../../../../lib/keeps';
import { disableAlwaysKeepOfSeries } from '../../../../../lib/series';

export const dynamic = 'force-dynamic';

/** ルートの引数 */
interface Context {
  params: Promise<{ seriesId: string }>;
}

/**
 * シリーズの「毎回残す」を外す（一覧の解除）。付いていなくても成功。残した番組はそのまま残る
 *
 * @param request 要求（使わない）
 * @param context ルートの引数（`params.seriesId`はシリーズの番号）
 * @returns 200 `{ alwaysKeep: false }`。400 `{ error: 'bad_request' }`。401 `{ error: 'viewer_required' }`
 */
export async function DELETE(request: Request, { params }: Context): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const seriesId = parseProgramId((await params).seriesId);
  if (seriesId === null) return json(400, { error: 'bad_request' });

  await disableAlwaysKeepOfSeries(getDb(), seriesId, user.id);
  return json(200, { alwaysKeep: false });
}
