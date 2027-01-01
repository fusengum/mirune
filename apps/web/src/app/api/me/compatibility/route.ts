/**
 * PUT /api/me/compatibility。自分の「互換性を優先する」を決める。
 *
 * 呼び出せる人：標準ユーザーを含む、ユーザーを選択した利用者（自分の分のみ変更する）。
 *
 * @module
 */
import { getCurrentUser } from '../../../../lib/current-user';
import { z } from 'zod';
import { json, viewerRequired } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { setPreferCompatibility } from '../../../../lib/users';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({ preferCompatibility: z.boolean() });

/**
 * 自分の「互換性を優先する」を決める。オンなら、再生は端末のコーデックに関係なくH.264で送る
 *
 * @returns 200 `{ preferCompatibility }`、400 `{ error: 'bad_request' }`、401
 *   `{ error: 'viewer_required' }`（ユーザー未選択）
 */
export async function PUT(request: Request): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  await setPreferCompatibility(getDb(), user.id, body.data.preferCompatibility);
  return json(200, { preferCompatibility: body.data.preferCompatibility });
}
