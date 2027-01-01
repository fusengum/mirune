/**
 * POST /api/setup/card-reader。B-CASのカードリーダーの確認を頼む。
 *
 * 呼び出せる人：初期設定の途中のみ、ユーザーの選択を要しない（初期設定が完了したあとは409）。
 *
 * @module
 */
import { getActorId } from '../../../../lib/current-user';
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { createSetupTask } from '../../../../lib/setup';
import { requireSetupInProgress } from '../../../../lib/setup-state';
import { signalSetupTask } from '../../../../lib/signals';

export const dynamic = 'force-dynamic';

/**
 * B-CASのカードリーダーの確認を頼む（初期設定の手順1の「準備の確認」）。
 * 録画サーバーがカードリーダーとカードの有無を確かめる。カードの番号などは読まない。
 * 結果は作業（tasks）を読む
 *
 * @returns 202 `{ taskId, enqueued: true }`（作業を積んだ。結果は作業を読む）、502
 *   `{ taskId, enqueued: false }`（作業を積めない）、409
 *   `{ error: 'setup_completed' }`（初期設定が完了している）
 */
export async function POST(): Promise<Response> {
  const userId = await getActorId();
  const done = await requireSetupInProgress(getDb());
  if (done !== null) return done;
  const created = await createSetupTask(
    getDb(),
    userId,
    { kind: 'check-card-reader' },
    { enqueue: signalSetupTask },
  );
  return json(created.enqueued ? 202 : 502, { taskId: created.id, enqueued: created.enqueued });
}
