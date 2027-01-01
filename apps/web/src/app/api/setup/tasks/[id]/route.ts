/**
 * GET /api/setup/tasks/{id}。作業の進み具合と結果を返す。
 *
 * 呼び出せる人：初期設定の途中は、ユーザーの選択を要しない。
 * 初期設定の完了後は管理者のみ（`denyUnlessAdmin`）。結果に設定の値（保存先のパス、
 * カードリーダーの接続先など）を含むため。
 *
 * @module
 */
import { denyUnlessAdmin } from '../../../../../lib/admin';
import { json } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import { loadSetupTask } from '../../../../../lib/setup';
import { requireSetupInProgress } from '../../../../../lib/setup-state';

export const dynamic = 'force-dynamic';

/**
 * 作業の進み具合と結果（画面が数秒ごとに読む）。初期設定の完了後は設定画面の作業でもあり、
 * 結果に設定の値（保存先のパス、カードリーダーの接続先など）を含むので、管理者のみ
 *
 * @returns 200 作業の進み具合と結果、404 `{ error: 'not_found' }`、401・403
 *   `{ error }`（初期設定の完了後に、管理者でない）
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const id = Number((await params).id);
  if (!Number.isInteger(id) || id <= 0) return json(404, { error: 'not_found' });
  if ((await requireSetupInProgress(getDb())) !== null) {
    const denied = await denyUnlessAdmin(request);
    if (denied !== null) return denied;
  }
  const task = await loadSetupTask(getDb(), id);
  if (task === null) return json(404, { error: 'not_found' });
  return json(200, task);
}
