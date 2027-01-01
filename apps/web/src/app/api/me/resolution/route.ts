/**
 * PUT /api/me/resolution。自分の既定の解像度を決める。
 *
 * 呼び出せる人：標準ユーザーを含む、ユーザーを選択した利用者（自分の分のみ変更する）。
 *
 * @module
 */
import { getCurrentUser } from '../../../../lib/current-user';
import { z } from 'zod';
import { resolutionSchema } from '@mirune/shared/playback';
import { json, viewerRequired } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { setDefaultResolution } from '../../../../lib/users';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({ resolution: resolutionSchema });

/**
 * 自分の既定の解像度（再生の最初の解像度）を決める。元の映像より高い値も保存でき、
 * 再生のたびに丸める
 *
 * @returns 200 `{ resolution }`、400 `{ error: 'bad_request' }`、401
 *   `{ error: 'viewer_required' }`（ユーザー未選択）
 */
export async function PUT(request: Request): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  await setDefaultResolution(getDb(), user.id, body.data.resolution);
  return json(200, { resolution: body.data.resolution });
}
