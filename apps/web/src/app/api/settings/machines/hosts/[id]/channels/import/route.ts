/**
 * マシンが受けられる局の取り込みの依頼。
 *
 * POST /api/settings/machines/hosts/{id}/channels/import。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { getActorId } from '../../../../../../../../lib/current-user';
import { handleChannelsImport } from '../../../../../../../../lib/machine-requests';

export const dynamic = 'force-dynamic';

/**
 * マシンが受けられる局のうち、選んだ放送の種類の局を取り込む作業を頼む。結果は作業（tasks）を読む。
 *
 * @returns 次の応答。
 * - `handleChannelsImport()`が返す応答（依頼を受け付けた結果。{id}や本文が不正なら4xx）
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const userId = await getActorId();
  return handleChannelsImport(request, userId, (await params).id);
}
