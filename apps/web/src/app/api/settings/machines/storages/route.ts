/**
 * 保存先の登録。
 *
 * POST /api/settings/machines/storages。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { handleStorageAdd } from '../../../../../lib/machine-requests';

export const dynamic = 'force-dynamic';

/**
 * 確認の済んだディレクトリを保存先として登録する。
 *
 * @returns 次の応答。
 * - `handleStorageAdd()`が返す応答（登録の結果。本文が不正なら4xx）
 */
export async function POST(request: Request): Promise<Response> {
  return handleStorageAdd(request);
}
