/**
 * ロゴの解析・確かめの中止。
 *
 * POST /api/settings/cm-skip/logos/{id}/cancel。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../../../../lib/api';
import { cancelLogo } from '../../../../../../../lib/cm-skip';
import { getDb } from '../../../../../../../lib/db';
import { signalCmLogoCancel } from '../../../../../../../lib/signals';

export const dynamic = 'force-dynamic';

const parseId = (raw: string): number | null => (/^\d{1,15}$/.test(raw) ? Number(raw) : null);

/**
 * 解析・確かめを中止して下書きに戻す。動いているジョブはencoderが数秒で止める。
 *
 * @returns 次の応答。
 * - 200 `{ cancelled: true }`
 * - 404 `{ error: 'not_found' }`
 * - 409 `{ error }`（中止できない状態）
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return json(404, { error: 'not_found' });
  const result = await cancelLogo(getDb(), id);
  if (!result.ok) return json(result.error === 'not_found' ? 404 : 409, { error: result.error });
  // シグナルが置けなくても行は下書きに戻っている（届いた結果はcoordinatorが状態を見て捨てる）
  await signalCmLogoCancel(id, true).catch(() => undefined);
  return json(200, { cancelled: true });
}
