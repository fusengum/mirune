/**
 * 変換の設定の追加。
 *
 * POST /api/settings/encoding/profiles。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { encodeProfileInputSchema } from '@mirune/shared/domain';
import { json } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import { createProfile } from '../../../../../lib/settings-profiles';
import { signalReconcile } from '../../../../../lib/signals';

export const dynamic = 'force-dynamic';

/**
 * 変換の設定を追加する。追加の指定は受け付けない。
 *
 * @returns 次の応答。
 * - 201 `{ id }`
 * - 400 `{ error: 'invalid', issues }`（issuesは検証のメッセージ）
 * - 400 `{ error }`
 * - 409 `{ error: 'name_taken' }`
 */
export async function POST(request: Request): Promise<Response> {
  const body = encodeProfileInputSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) {
    return json(400, { error: 'invalid', issues: body.error.issues.map((issue) => issue.message) });
  }
  const result = await createProfile(getDb(), body.data);
  if (!result.ok) return json(result.error === 'name_taken' ? 409 : 400, { error: result.error });
  signalReconcile();
  return json(201, { id: result.id });
}
