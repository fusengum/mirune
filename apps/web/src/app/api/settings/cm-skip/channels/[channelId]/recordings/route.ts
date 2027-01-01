/**
 * ロゴ作りに使える録画の一覧。
 *
 * GET /api/settings/cm-skip/channels/{channelId}/recordings。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../../../../lib/api';
import { listLogoRecordings } from '../../../../../../../lib/cm-skip';
import { getDb } from '../../../../../../../lib/db';

export const dynamic = 'force-dynamic';

const parseId = (raw: string): number | null => (/^\d{1,15}$/.test(raw) ? Number(raw) : null);

/**
 * ロゴ作りに使える録画を返す（DRが残る、終わった20分以上。30分以上を先に、新しい順）。
 *
 * @returns 次の応答。
 * - 200 `{ recordings }`
 * - 404 `{ error: 'not_found' }`（{channelId}が不正）
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ channelId: string }> },
): Promise<Response> {
  const channelId = parseId((await params).channelId);
  if (channelId === null) return json(404, { error: 'not_found' });
  return json(200, { recordings: await listLogoRecordings(getDb(), channelId, new Date()) });
}
