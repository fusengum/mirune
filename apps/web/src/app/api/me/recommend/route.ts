/**
 * PUT /api/me/recommend。おすすめの設定を切り替える。
 *
 * 呼び出せる人：標準ユーザーを含む、ユーザーを選択した利用者（自分の分のみ変更する）。
 *
 * @module
 */
import { z } from 'zod';
import { getCurrentUser } from '../../../../lib/current-user';
import { json, viewerRequired } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { setRecommendSettings } from '../../../../lib/recommend-settings';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({ hideRoutine: z.boolean() }).strict();

/**
 * おすすめの設定を切り替える（自分の分）。切り替えたあと、おすすめを作り直す
 *
 * @returns 200 `{ hideRoutine }`（切り替えたあとの設定）、400 `{ error: 'bad_request' }`、401
 *   `{ error: 'viewer_required' }`（ユーザー未選択）
 */
export async function PUT(request: Request): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  return json(200, await setRecommendSettings(getDb(), user.id, body.data));
}
