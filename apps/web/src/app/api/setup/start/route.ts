/**
 * POST /api/setup/start。全録を始める。
 *
 * 呼び出せる人：初期設定の途中のみ、ユーザーの選択を要しない（初期設定が完了したあとは409）。
 *
 * @module
 */
import { getActorId } from '../../../../lib/current-user';
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { startRecording } from '../../../../lib/setup';
import { requireSetupInProgress, resetSetupGateCache } from '../../../../lib/setup-state';
import { cancelMirakcConfig, signalMirakcConfig } from '../../../../lib/signals';

export const dynamic = 'force-dynamic';

/**
 * 全録を始める。下書きを設定画面と同じ保存に通し（検証に通らなければ400で何も変えない）、
 * 初期設定の完了を記録する。反映は今すぐ（画面が事前に確認している）
 *
 * @returns 200 `startRecording`の結果に`enqueueFailed`（反映の依頼を積めなかったか）を加えたもの、
 *   400 `{ error, issues }`（下書きが検証に通らない）、409
 *   `{ error: 'setup_completed' }`（初期設定が完了している）
 */
export async function POST(): Promise<Response> {
  const userId = await getActorId();
  const done = await requireSetupInProgress(getDb());
  if (done !== null) return done;
  let enqueueFailed = false;
  const result = await startRecording(getDb(), userId, {
    enqueue: async (revisionId, scheduledAt) => {
      try {
        await signalMirakcConfig(revisionId, scheduledAt);
      } catch {
        enqueueFailed = true;
      }
    },
    cancel: cancelMirakcConfig,
  });
  if (!result.ok) return json(400, { error: result.error, issues: result.issues });
  resetSetupGateCache();
  return json(200, { ...result, enqueueFailed });
}
