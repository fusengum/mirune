/**
 * POST /api/setup/scan。チャンネルの検出を始める。
 *
 * 呼び出せる人：初期設定の途中のみ、ユーザーの選択を要しない（初期設定が完了したあとは409）。
 *
 * @module
 */
import { getActorId } from '../../../../lib/current-user';
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { scanRequestSchema, startScan } from '../../../../lib/setup';
import { signalSetupTask } from '../../../../lib/signals';
import { requireSetupInProgress } from '../../../../lib/setup-state';

export const dynamic = 'force-dynamic';

/**
 * チャンネルの検出を始める。進み具合と結果は作業（tasks）を読む
 *
 * @returns 202（検出を積んだ。本文は`startScan`の結果）、502（積めない。同じ本文）、400
 *   `{ error }`（要求の形、または検出の条件が正しくない）、409 `{ error: 'running' }`（検出の最中）
 *   、また409 `{ error: 'setup_completed' }`（初期設定が完了している）
 */
export async function POST(request: Request): Promise<Response> {
  const userId = await getActorId();
  const done = await requireSetupInProgress(getDb());
  if (done !== null) return done;
  const body = scanRequestSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const result = await startScan(getDb(), userId, body.data, { enqueue: signalSetupTask });
  if (!result.ok) return json(result.error === 'running' ? 409 : 400, { error: result.error });
  return json(result.enqueued ? 202 : 502, result);
}
