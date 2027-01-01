/**
 * PUT /api/me/auto-skip-cm。自分の「CMを自動でとばす」を切り替える。
 *
 * 呼び出せる人：標準ユーザーを含む、ユーザーを選択した利用者（自分の分のみ変更する）。
 *
 * @module
 */
import { getCurrentUser } from '../../../../lib/current-user';
import { z } from 'zod';
import { json, viewerRequired } from '../../../../lib/api';
import { setAutoSkipCm } from '../../../../lib/cm-playback';
import { getDb } from '../../../../lib/db';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({ autoSkipCm: z.boolean() });

/**
 * 自分の「CMを自動でとばす」を切り替える（人ごと、既定オフ）
 *
 * @returns 200 `{ autoSkipCm }`、400 `{ error: 'bad_request' }`、401
 *   `{ error: 'viewer_required' }`（ユーザー未選択）
 */
export async function PUT(request: Request): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  await setAutoSkipCm(getDb(), user.id, body.data.autoSkipCm);
  return json(200, { autoSkipCm: body.data.autoSkipCm });
}
