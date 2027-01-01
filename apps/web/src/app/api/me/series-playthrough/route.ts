/**
 * PUT /api/me/series-playthrough。シリーズの連続再生の設定を切り替える。
 *
 * 呼び出せる人：標準ユーザーを含む、ユーザーを選択した利用者（自分の分のみ変更する）。
 *
 * @module
 */
import { z } from 'zod';
import { getCurrentUser } from '../../../../lib/current-user';
import { json, viewerRequired } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { setSeriesPlaythroughSettings } from '../../../../lib/series-playthrough-settings';

export const dynamic = 'force-dynamic';

const bodySchema = z
  .object({ autoNext: z.boolean().optional(), skipWatched: z.boolean().optional() })
  .strict()
  .refine((body) => body.autoNext !== undefined || body.skipWatched !== undefined);

/**
 * シリーズの連続再生の設定を切り替える。渡した項目のみ変更する
 *
 * @returns 200 `{ autoNext, skipWatched }`（変更後の設定）、400 `{ error: 'bad_request' }`、401
 *   `{ error: 'viewer_required' }`（ユーザー未選択）
 */
export async function PUT(request: Request): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  return json(200, await setSeriesPlaythroughSettings(getDb(), user.id, body.data));
}
