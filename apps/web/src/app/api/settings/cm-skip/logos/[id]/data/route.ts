/**
 * ロゴのデータの配信。
 *
 * GET /api/settings/cm-skip/logos/{id}/data。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../../../../lib/api';
import { logoData } from '../../../../../../../lib/cm-skip';
import { getDb } from '../../../../../../../lib/db';

export const dynamic = 'force-dynamic';

const parseId = (raw: string): number | null => (/^\d{1,15}$/.test(raw) ? Number(raw) : null);

/**
 * ロゴのデータ（Miruneの形）を返す。画面がロゴの絵と、場面の上の位置を描くのに使う。
 *
 * @returns 次の応答。
 * - 200 ロゴのデータ（`application/octet-stream`、60秒のprivateキャッシュ）
 * - 404 `{ error: 'not_found' }`
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return json(404, { error: 'not_found' });
  const data = await logoData(getDb(), id);
  if (data === null) return json(404, { error: 'not_found' });
  return new Response(new Uint8Array(data), {
    headers: {
      'content-type': 'application/octet-stream',
      'cache-control': 'private, max-age=60',
      'x-content-type-options': 'nosniff',
    },
  });
}
