/**
 * PUT・DELETE /api/setup/hosts/{id}。マシンの変更と削除。
 *
 * 呼び出せる人：初期設定の途中のみ、ユーザーの選択を要しない（初期設定が完了したあとは409）。
 *
 * @module
 */
import { json } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import { deleteHost, hostUpdateSchema, updateHost } from '../../../../../lib/setup';
import { requireSetupInProgress } from '../../../../../lib/setup-state';

export const dynamic = 'force-dynamic';

interface Params {
  params: Promise<{ id: string }>;
}

const idOf = async (params: Params['params']) => {
  const id = Number((await params).id);
  return Number.isInteger(id) && id > 0 ? id : null;
};

/**
 * マシンの名前と接続先を変更する
 *
 * @returns 200 `{ id }`、400 `{ error: 'bad_request' }`、404 `{ error: 'not_found' }`、409
 *   `{ error: 'setup_completed' }`（初期設定が完了している）
 */
export async function PUT(request: Request, { params }: Params): Promise<Response> {
  const done = await requireSetupInProgress(getDb());
  if (done !== null) return done;
  const id = await idOf(params);
  if (id === null) return json(404, { error: 'not_found' });
  const body = hostUpdateSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const result = await updateHost(getDb(), id, body.data);
  if (!result.ok) return json(result.error === 'not_found' ? 404 : 400, { error: result.error });
  return json(200, { id });
}

/**
 * マシンとそのチューナーを削除する
 *
 * @returns 200 `{ id }`、404 `{ error: 'not_found' }`、409
 *   `{ error: 'setup_completed' }`（初期設定が完了している）
 */
export async function DELETE(request: Request, { params }: Params): Promise<Response> {
  const done = await requireSetupInProgress(getDb());
  if (done !== null) return done;
  const id = await idOf(params);
  if (id === null) return json(404, { error: 'not_found' });
  const result = await deleteHost(getDb(), id);
  if (!result.ok) return json(404, { error: result.error });
  return json(200, { id });
}
