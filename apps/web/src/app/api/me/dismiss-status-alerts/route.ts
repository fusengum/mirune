/**
 * POST /api/me/dismiss-status-alerts。ホームの全録の状態を知らせる表示を「確認しました」にする。
 *
 * 呼び出せる人：標準ユーザーを含む、ユーザーを選択した利用者（自分の分のみ）。
 *
 * @module
 */
import { z } from 'zod';
import { getCurrentUser } from '../../../../lib/current-user';
import { json, viewerRequired } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { dismissStatusAlerts } from '../../../../lib/home';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({ keys: z.array(z.string().max(2000)).min(1).max(50) });

/**
 * ホームの全録の状態を知らせる表示を「確認しました」にする（人ごと）。同じ内容の表示のみ消え、
 * 新しい異常は出る
 *
 * @returns 200 `{ ok: true }`、400 `{ error: 'bad_request' }`、401
 *   `{ error: 'viewer_required' }`（ユーザー未選択）
 */
export async function POST(request: Request): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  await dismissStatusAlerts(getDb(), user.id, body.data.keys);
  return json(200, { ok: true });
}
