/**
 * PUT /api/me/captions。自分の「字幕を表示する」を切り替える。
 *
 * 呼び出せる人：標準ユーザーを含む、ユーザーを選択した利用者（自分の分のみ変更する）。
 *
 * @module
 */
import { getCurrentUser } from '../../../../lib/current-user';
import { z } from 'zod';
import { json, viewerRequired } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { setCaptionsOn } from '../../../../lib/viewer-prefs';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({ captionsOn: z.boolean() });

/**
 * 自分の「字幕を表示する」を切り替える（人ごと、既定オフ。どの端末でも同じ）
 *
 * @returns 200 `{ captionsOn }`、400 `{ error: 'bad_request' }`、401
 *   `{ error: 'viewer_required' }`（ユーザー未選択）
 */
export async function PUT(request: Request): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  await setCaptionsOn(getDb(), user.id, body.data.captionsOn);
  return json(200, { captionsOn: body.data.captionsOn });
}
