/**
 * GET /api/channels/{id}/logo：局ロゴ（PNG）を返す。
 *
 * 呼び出せる人：LANとTailscaleから開けるすべての端末（ユーザーの選択は不要。管理者のみの制限もない）。
 * @module
 */
import type { NextRequest } from 'next/server';
import { json } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import { etagMatches, getChannelLogo } from '../../../../../lib/logos';

export const dynamic = 'force-dynamic';

/** ルートの引数 */
interface Context {
  params: Promise<{ id: string }>;
}

/**
 * 局の番組表向けの局ロゴ（PNG）。放送で送られているロゴをworkerが集めてDBに入れてある。
 * ロゴのバージョンと中身でETagを付け、長めにブラウザに持たせる
 * （URLの`?v=`はロゴのバージョン。差し替わると変わる）。
 *
 * @param request 要求（`if-none-match`ヘッダーを読む）
 * @param context ルートの引数（`params.id`は局の番号）
 * @returns 200 本文はPNG。304 本文なし（ETagが一致）。404 `{ error: 'not_found' }`（番号が不正、またはロゴがない）
 */
export async function GET(request: NextRequest, context: Context): Promise<Response> {
  const raw = (await context.params).id;
  const id = /^\d{1,15}$/.test(raw) ? Number(raw) : null;
  if (id === null) return json(404, { error: 'not_found' });

  const logo = await getChannelLogo(getDb(), id);
  if (logo === null) return json(404, { error: 'not_found' });
  const { etag, png } = logo;

  const headers = {
    'cache-control': 'private, max-age=604800',
    etag,
    'x-content-type-options': 'nosniff',
  };
  if (etagMatches(request.headers.get('if-none-match'), etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(new Uint8Array(png), {
    status: 200,
    headers: { ...headers, 'content-type': 'image/png', 'content-length': String(png.length) },
  });
}
