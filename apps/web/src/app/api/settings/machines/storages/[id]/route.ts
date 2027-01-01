/**
 * 保存先の名前の変更。
 *
 * PUT /api/settings/machines/storages/{id}。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../../../lib/api';
import { getDb } from '../../../../../../lib/db';
import { renameStorage, storageRenameSchema } from '../../../../../../lib/settings-machines';

export const dynamic = 'force-dynamic';

/**
 * 保存先の名前を変更する（空で解除）。ディレクトリや使い方は変えない。
 *
 * @returns 次の応答。
 * - 200 `{ id }`
 * - 400 `{ error: 'bad_request' }`（本文が不正）
 * - 404 `{ error: 'not_found' }`
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const id = Number((await params).id);
  if (!Number.isInteger(id) || id <= 0) return json(404, { error: 'not_found' });
  const body = storageRenameSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const renamed = await renameStorage(getDb(), id, body.data.displayName);
  return renamed ? json(200, { id }) : json(404, { error: 'not_found' });
}
