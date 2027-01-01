/**
 * POST /api/playback/errors。プレーヤーが再生の致命的なエラーをサーバーのログに知らせる。
 *
 * 呼び出せる人：ユーザーの選択を要しない（LANとTailscaleから開いた利用者。
 * ユーザーの確認は行わない）。
 *
 * @module
 */
import { json } from '../../../../lib/api';
import { logPlaybackError, playbackErrorReportSchema } from '../../../../lib/playback-error-log';

export const dynamic = 'force-dynamic';

/** 本文の上限（バイト）。知らせは数百バイトで、これより大きいものは読まない */
const MAX_BODY_BYTES = 8 * 1024;

/**
 * プレーヤーが再生の致命的なエラーを知らせる。ログに残すだけで、
 * 何も変えない（別のサイトからのPOSTは、
 * ほかのAPIと同じくproxy.tsが断る）
 *
 * @returns 204（本文なし。ログに残した）、400 `{ error: 'bad_request' }`（本文が壊れている）、413
 *   `{ error: 'bad_request' }`（本文が上限より大きい）
 */
export async function POST(request: Request): Promise<Response> {
  const text = await request.text().catch(() => '');
  if (text.length > MAX_BODY_BYTES) return json(413, { error: 'bad_request' });
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // 下のsafeParseで断る
  }
  const body = playbackErrorReportSchema.safeParse(parsed);
  if (!body.success) return json(400, { error: 'bad_request' });
  logPlaybackError(body.data);
  return new Response(null, { status: 204 });
}
