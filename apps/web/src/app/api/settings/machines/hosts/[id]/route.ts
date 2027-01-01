/**
 * マシンの名前の変更。
 *
 * PUT /api/settings/machines/hosts/{id}。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { z } from 'zod';
import { json } from '../../../../../../lib/api';
import { getDb } from '../../../../../../lib/db';
import { updateHost } from '../../../../../../lib/setup';

export const dynamic = 'force-dynamic';

const schema = z.object({ displayName: z.string().max(80).nullable() });

/**
 * マシンの名前を変更する（空で解除）。接続先は変えない（mirakcの設定が変わるため、削除して登録し直す）。
 *
 * @returns 次の応答。
 * - 200 `{ id }`
 * - 400 `{ error: 'bad_request' }`（本文が不正）
 * - 400 `{ error }`（更新できない）
 * - 404 `{ error: 'not_found' }`
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const id = Number((await params).id);
  if (!Number.isInteger(id) || id <= 0) return json(404, { error: 'not_found' });
  const body = schema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const result = await updateHost(getDb(), id, { displayName: body.data.displayName });
  if (!result.ok) return json(result.error === 'not_found' ? 404 : 400, { error: result.error });
  return json(200, { id });
}
