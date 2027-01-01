/**
 * マシンが受けられる局の数を読む依頼。
 *
 * POST /api/settings/machines/hosts/{id}/channels/read。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { getActorId } from '../../../../../../../../lib/current-user';
import { handleChannelsRead } from '../../../../../../../../lib/machine-requests';

export const dynamic = 'force-dynamic';

/**
 * マシンが受けられる局の数を読む作業を頼む（何も書かない）。結果は作業（tasks）を読む。
 *
 * @returns 次の応答。
 * - `handleChannelsRead()`が返す応答（依頼を受け付けた結果。{id}や本文が不正なら4xx）
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const userId = await getActorId();
  return handleChannelsRead(request, userId, (await params).id);
}
