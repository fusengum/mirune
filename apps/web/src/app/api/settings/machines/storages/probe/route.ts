/**
 * 保存先のディレクトリの確認の依頼。
 *
 * POST /api/settings/machines/storages/probe。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { getActorId } from '../../../../../../lib/current-user';
import { handleStorageProbe } from '../../../../../../lib/machine-requests';

export const dynamic = 'force-dynamic';

/**
 * 保存先のディレクトリの確認（作って容量を測る）を頼む。
 *
 * @returns 次の応答。
 * - `handleStorageProbe()`が返す応答（依頼を受け付けた結果。本文が不正なら4xx）
 */
export async function POST(request: Request): Promise<Response> {
  const userId = await getActorId();
  return handleStorageProbe(request, userId);
}
