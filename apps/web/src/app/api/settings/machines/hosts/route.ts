/**
 * チューナーのあるマシンの登録。
 *
 * POST /api/settings/machines/hosts。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { handleHostCreate } from '../../../../../lib/machine-requests';

export const dynamic = 'force-dynamic';

/**
 * チューナーのあるマシンを登録する。全録の設定には関わらないので、保存はすぐ。
 *
 * @returns 次の応答。
 * - `handleHostCreate()`が返す応答（登録の結果。本文が不正なら4xx）
 */
export async function POST(request: Request): Promise<Response> {
  return handleHostCreate(request);
}
