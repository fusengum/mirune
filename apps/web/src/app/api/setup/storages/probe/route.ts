/**
 * POST /api/setup/storages/probe。保存先にするディレクトリの確認を頼む。
 *
 * 呼び出せる人：初期設定の途中のみ、ユーザーの選択を要しない（初期設定が完了したあとは409）。
 *
 * @module
 */
import { getActorId } from '../../../../../lib/current-user';
import { getDb } from '../../../../../lib/db';
import { handleStorageProbe } from '../../../../../lib/machine-requests';
import { requireSetupInProgress } from '../../../../../lib/setup-state';

export const dynamic = 'force-dynamic';

/**
 * 保存先にするディレクトリの確認（作って容量を測る）を頼む
 *
 * @returns 202 `{ taskId, enqueued: true }`（作業を積んだ。結果は作業を読む）、502
 *   `{ taskId, enqueued: false }`（作業を積めない）、400 `{ error: 'bad_request' }`、409
 *   `{ error: 'setup_completed' }`（初期設定が完了している）
 */
export async function POST(request: Request): Promise<Response> {
  const userId = await getActorId();
  const done = await requireSetupInProgress(getDb());
  if (done !== null) return done;
  return handleStorageProbe(request, userId);
}
