/**
 * 変換の設定の更新と削除。
 *
 * PUT・DELETE /api/settings/encoding/profiles/{id}。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { encodeProfileInputSchema } from '@mirune/shared/domain';
import { json } from '../../../../../../lib/api';
import { getDb } from '../../../../../../lib/db';
import { deleteProfile, updateProfile } from '../../../../../../lib/settings-profiles';
import { signalReconcile } from '../../../../../../lib/signals';

export const dynamic = 'force-dynamic';

const parseId = async (params: Promise<{ id: string }>): Promise<number | null> => {
  const id = Number((await params).id);
  return Number.isInteger(id) && id > 0 ? id : null;
};

/**
 * 変換の設定を更新する。追加の指定は変えない。同梱の設定の名前は変えられない。
 *
 * @returns 次の応答。
 * - 200 `{ id }`
 * - 400 `{ error: 'invalid', issues }`（issuesは検証のメッセージ）
 * - 400 `{ error }`（同梱の設定の名前を変えるときは`builtin_name`など）
 * - 404 `{ error: 'not_found' }`
 * - 409 `{ error: 'name_taken' }`
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const id = await parseId(params);
  if (id === null) return json(404, { error: 'not_found' });
  const body = encodeProfileInputSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) {
    return json(400, { error: 'invalid', issues: body.error.issues.map((issue) => issue.message) });
  }
  const result = await updateProfile(getDb(), id, body.data);
  if (!result.ok) {
    const status = result.error === 'not_found' ? 404 : result.error === 'name_taken' ? 409 : 400;
    return json(status, { error: result.error });
  }
  signalReconcile();
  return json(200, { id: result.id });
}

/**
 * 変換の設定を削除する。同梱の設定は消せず、使われていれば消せない。
 *
 * @returns 次の応答。
 * - 200 `{ deleted: true }`
 * - 400 `{ error }`（同梱の設定は`builtin`）
 * - 404 `{ error: 'not_found' }`
 * - 409 `{ error: 'in_use', rules, channels }`（使っているルールと局の件数）
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const id = await parseId(params);
  if (id === null) return json(404, { error: 'not_found' });
  const result = await deleteProfile(getDb(), id);
  if (result.ok) return json(200, { deleted: true });
  if (result.error === 'in_use') {
    return json(409, { error: 'in_use', rules: result.rules, channels: result.channels });
  }
  return json(result.error === 'not_found' ? 404 : 400, { error: result.error });
}
