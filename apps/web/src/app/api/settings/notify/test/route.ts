/**
 * テスト通知。
 *
 * POST /api/settings/notify/test。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import { createTestNotification } from '../../../../../lib/settings-notify';
import { signalNotify } from '../../../../../lib/signals';

export const dynamic = 'force-dynamic';

/**
 * テスト通知を送る。記録を作って、送るのはworkerに頼む。
 *
 * @returns 次の応答。
 * - 202 `{ id }`（通知の記録のid）
 * - 409 `{ error }`（通知を送れない設定）
 * - 502 `{ error: 'unavailable', id }`（workerへ頼めなかった）
 */
export async function POST(): Promise<Response> {
  const created = await createTestNotification(getDb());
  if ('error' in created) return json(409, { error: created.error });
  try {
    await signalNotify(created.id);
  } catch {
    return json(502, { error: 'unavailable', id: created.id });
  }
  return json(202, { id: created.id });
}
