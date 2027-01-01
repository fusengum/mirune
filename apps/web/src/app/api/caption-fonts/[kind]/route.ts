/**
 * GET /api/caption-fonts/{kind}：入れた字幕の字体（WOFF）を配る。
 *
 * 呼び出せる人：LANとTailscaleから開けるすべての端末（ユーザーの選択は不要。管理者のみの制限もない）。
 *
 * @see docs/design/playback.md §11.7
 * @module
 */
import { captionFontKinds } from '@mirune/shared/domain';
import { isCrossSite, json } from '../../../../lib/api';
import { captionFontData, captionFontVersion } from '../../../../lib/caption-fonts';
import { getDb } from '../../../../lib/db';
import { ttfToWoff } from '../../../../lib/woff';

export const dynamic = 'force-dynamic';

/** WOFFに包んだ字体を、バージョンごとに覚えておくキャッシュ（包むのに数百ミリ秒かかる。3つで15MBほど） */
const woffCache = new Map<string, Uint8Array>();

/**
 * 入れた字幕の字体を、WOFFに包んで配る。URLにバージョンを示す`?v=`が付くので、端末には長く覚えさせる。
 * ETagで、`?v=`のないURLの読み直しも本体なしで済ませる。
 * Next.jsはこの応答を圧縮せず、content-encodingの見出しも落とすので、字体そのものをWOFFに包んで縮める（8MBほどが5MBほど）
 *
 * @param request 要求（`if-none-match`と、別のサイトからの要求かの判定に使う）
 * @param context ルートの引数（`params.kind`は字体の種類）
 * @returns 200 本文はWOFF（`font/woff`）。304 本文なし（ETagが一致）。
 * 403 `{ error: 'cross_site' }`。404 `{ error: 'not_found' }`（種類が不明、または字体が入っていない）
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ kind: string }> },
): Promise<Response> {
  const { kind } = await params;
  if (isCrossSite(request)) return json(403, { error: 'cross_site' });
  const known = captionFontKinds.find((k) => k === kind);
  if (known === undefined) return json(404, { error: 'not_found' });
  const db = getDb();
  const version = await captionFontVersion(db, known);
  if (version === null) return json(404, { error: 'not_found' });
  const etag = `"${known}-${version}"`;
  const headers = {
    etag,
    'cache-control': 'private, max-age=31536000, immutable',
  };
  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, { status: 304, headers });
  }
  let woff = woffCache.get(etag);
  if (woff === undefined) {
    const data = await captionFontData(db, known);
    if (data === null) return json(404, { error: 'not_found' });
    woff = await ttfToWoff(new Uint8Array(data));
    for (const key of woffCache.keys()) if (key.startsWith(`"${known}-`)) woffCache.delete(key);
    woffCache.set(etag, woff);
  }
  return new Response(new Uint8Array(woff), {
    headers: { ...headers, 'content-type': 'font/woff' },
  });
}
