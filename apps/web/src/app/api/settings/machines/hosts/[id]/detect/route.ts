/**
 * マシンのチューナーの検出の依頼。
 *
 * POST /api/settings/machines/hosts/{id}/detect。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { getActorId } from '../../../../../../../lib/current-user';
import { handleDetect } from '../../../../../../../lib/machine-requests';

export const dynamic = 'force-dynamic';

/**
 * ネットワーク越しのマシンのチューナーの検出を頼む。結果は作業（tasks）を読む。
 *
 * @returns 次の応答。
 * - `handleDetect()`が返す応答（依頼を受け付けた結果。{id}が不正なら4xx）
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const userId = await getActorId();
  return handleDetect(userId, (await params).id);
}
