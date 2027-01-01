/**
 * 同梱の変換の設定を最初の値に戻す。
 *
 * POST /api/settings/encoding/profiles/{id}/reset。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../../../../lib/api';
import { getDb } from '../../../../../../../lib/db';
import { resetProfile } from '../../../../../../../lib/settings-profiles';
import { signalReconcile } from '../../../../../../../lib/signals';

export const dynamic = 'force-dynamic';

/**
 * 同梱の変換の設定を最初の値に戻す。
 *
 * @returns 次の応答。
 * - 200 `{ reset: true }`
 * - 400 `{ error: 'not_builtin' }`（同梱でない設定）
 * - 404 `{ error: 'not_found' }`
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const id = Number((await params).id);
  if (!Number.isInteger(id) || id <= 0) return json(404, { error: 'not_found' });
  const result = await resetProfile(getDb(), id);
  if (!result.ok) return json(result.error === 'not_found' ? 404 : 400, { error: result.error });
  signalReconcile();
  return json(200, { reset: true });
}
