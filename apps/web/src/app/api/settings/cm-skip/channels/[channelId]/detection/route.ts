/**
 * 局の「CM解析する」のオン・オフ。
 *
 * PUT /api/settings/cm-skip/channels/{channelId}/detection。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { z } from 'zod';
import { json } from '../../../../../../../lib/api';
import { setChannelCmDetection } from '../../../../../../../lib/cm-skip';
import { getDb } from '../../../../../../../lib/db';
import { signalReconcile } from '../../../../../../../lib/signals';

export const dynamic = 'force-dynamic';

const parseId = (raw: string): number | null => (/^\d{1,15}$/.test(raw) ? Number(raw) : null);
const bodySchema = z.object({ enabled: z.boolean() });

/**
 * 局の「CM解析する」をオン・オフする。ロゴは消さない。
 *
 * オフにしたときは、順番待ちを取り消してもらうため突き合わせのシグナルを出す（シグナルが届かなくても、5分ごとの突き合わせが片づける）。調べ終えた結果は残る。
 *
 * @returns 次の応答。
 * - 200 `{ enabled }`
 * - 400 `{ error: 'bad_request' }`（本文が不正）
 * - 404 `{ error: 'not_found' }`（{channelId}が不正、または局がない）
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ channelId: string }> },
): Promise<Response> {
  const channelId = parseId((await params).channelId);
  if (channelId === null) return json(404, { error: 'not_found' });
  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  if (!(await setChannelCmDetection(getDb(), channelId, body.data.enabled))) {
    return json(404, { error: 'not_found' });
  }
  signalReconcile();
  return json(200, { enabled: body.data.enabled });
}
