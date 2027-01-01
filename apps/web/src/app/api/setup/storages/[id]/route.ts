/**
 * DELETE /api/setup/storages/{id}。保存先の登録を外す。
 *
 * 呼び出せる人：初期設定の途中のみ、ユーザーの選択を要しない（初期設定が完了したあとは409）。
 *
 * @module
 */
import { json } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import { deleteStorage } from '../../../../../lib/setup';
import { requireSetupInProgress } from '../../../../../lib/setup-state';

export const dynamic = 'force-dynamic';

/**
 * 保存先の登録を外す（ディスクの中身は触らない）
 *
 * @returns 200 `{ id }`、404 `{ error: 'not_found' }`、409
 *   `{ error: 'setup_completed' }`（初期設定が完了している）
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const done = await requireSetupInProgress(getDb());
  if (done !== null) return done;
  const id = Number((await params).id);
  if (!Number.isInteger(id) || id <= 0) return json(404, { error: 'not_found' });
  const deleted = await deleteStorage(getDb(), id);
  return deleted ? json(200, { id }) : json(404, { error: 'not_found' });
}
