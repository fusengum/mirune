/**
 * ロゴ作りの開始。
 *
 * POST /api/settings/cm-skip/logos。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { getActorId } from '../../../../../lib/current-user';
import { json } from '../../../../../lib/api';
import { createLogo, createLogoSchema } from '../../../../../lib/cm-skip';
import { getDb } from '../../../../../lib/db';
import { signalCmLogo } from '../../../../../lib/signals';

export const dynamic = 'force-dynamic';

/**
 * ロゴを作り始める：下書きを作り、候補の場面を頼む。頼めなかったとき（Redisが落ちている）は、下書きは残し、requestedをfalseで返す（「ほかの場面」で頼み直せる）。
 *
 * @returns 次の応答。
 * - 201 `{ id, requested }`
 * - 400 `{ error: 'bad_request' }`（本文が不正）
 * - 404 `{ error }`（局や録画がない）
 * - 409 `{ error: 'working_exists' }`（局に作業中のロゴがある）
 */
export async function POST(request: Request): Promise<Response> {
  const userId = await getActorId();
  const body = createLogoSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const result = await createLogo(getDb(), body.data, userId, new Date());
  if (!result.ok) {
    return json(result.error === 'working_exists' ? 409 : 404, { error: result.error });
  }
  let requested = true;
  try {
    await signalCmLogo(result.id, 'frames', 0);
  } catch {
    requested = false;
  }
  return json(201, { id: result.id, requested });
}
