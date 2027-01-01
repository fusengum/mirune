/**
 * ロゴ作りの別の場面の依頼。
 *
 * POST /api/settings/cm-skip/logos/{id}/frames。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../../../../lib/api';
import { canRequestFrames, framesRequestSchema } from '../../../../../../../lib/cm-skip';
import { getDb } from '../../../../../../../lib/db';
import { signalCmLogo } from '../../../../../../../lib/signals';

export const dynamic = 'force-dynamic';

const parseId = (raw: string): number | null => (/^\d{1,15}$/.test(raw) ? Number(raw) : null);

/**
 * 別の場面（位置を替えた1枚）を頼む（下書きのときだけ）。
 *
 * @returns 次の応答。
 * - 202 `{ requested: true }`
 * - 400 `{ error: 'bad_request' }`（本文が不正）
 * - 404 `{ error: 'not_found' }`
 * - 409 `{ error }`（下書きでない）
 * - 503 `{ error: 'not_requested' }`（シグナルを置けなかった）
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return json(404, { error: 'not_found' });
  const body = framesRequestSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const result = await canRequestFrames(getDb(), id);
  if (!result.ok) return json(result.error === 'not_found' ? 404 : 409, { error: result.error });
  try {
    await signalCmLogo(id, 'frames', body.data.round);
  } catch {
    return json(503, { error: 'not_requested' });
  }
  return json(202, { requested: true });
}
