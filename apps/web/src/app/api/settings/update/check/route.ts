/**
 * 新しいバージョンを今すぐ確認する。
 *
 * POST /api/settings/update/check。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @see docs/design/release-update.md §5.3
 * @module
 */
import { json } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import { loadReleaseStatus } from '../../../../../lib/release-status';
import { signalReleaseCheck } from '../../../../../lib/signals';

export const dynamic = 'force-dynamic';

/**
 * 確認をcoordinatorに頼む。
 *
 * @returns 次の応答。
 * - 202 `{ ok: true }`
 * - 409 `{ error: 'not_configured' }`（取得元を設定していない）
 * - 502 `{ error: 'unavailable' }`（workerへ頼めなかった）
 */
export async function POST(): Promise<Response> {
  if ((await loadReleaseStatus(getDb())).provider === null) {
    return json(409, { error: 'not_configured' });
  }
  try {
    await signalReleaseCheck();
  } catch {
    return json(502, { error: 'unavailable' });
  }
  return json(202, { ok: true });
}
