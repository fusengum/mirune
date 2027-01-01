/**
 * B-CASのカードリーダーの確認の依頼。
 *
 * POST /api/settings/card-reader/check。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { getActorId } from '../../../../../lib/current-user';
import { handleCardReaderCheck } from '../../../../../lib/machine-requests';

export const dynamic = 'force-dynamic';

/**
 * B-CASのカードリーダーの確認を頼む（設定「マシンとチューナー」）。カードの番号などは読まない。結果は作業（tasks）を読む。
 *
 * @returns 次の応答。
 * - `handleCardReaderCheck()`が返す応答（依頼を受け付けた結果）
 */
export async function POST(): Promise<Response> {
  return handleCardReaderCheck(await getActorId());
}
