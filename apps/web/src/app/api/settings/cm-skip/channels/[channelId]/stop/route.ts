/**
 * 局のCMを探すのをやめる。
 *
 * POST /api/settings/cm-skip/channels/{channelId}/stop。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../../../../lib/api';
import { stopChannel } from '../../../../../../../lib/cm-skip';
import { getDb } from '../../../../../../../lib/db';

export const dynamic = 'force-dynamic';

const parseId = (raw: string): number | null => (/^\d{1,15}$/.test(raw) ? Number(raw) : null);

/**
 * 局のCMを探すのをやめる（使用中のロゴを使い終わりにする）。
 *
 * @returns 次の応答。
 * - 200 `{ stopped }`
 * - 404 `{ error: 'not_found' }`（{channelId}が不正）
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ channelId: string }> },
): Promise<Response> {
  const channelId = parseId((await params).channelId);
  if (channelId === null) return json(404, { error: 'not_found' });
  return json(200, { stopped: await stopChannel(getDb(), channelId, new Date()) });
}
