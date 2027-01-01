/**
 * GET /api/playback/hls/{sessionId}/{file}。再生のプレイリストとセグメントを配る。
 *
 * 呼び出せる人：ユーザーの選択を要しない（LANとTailscaleから開いた利用者。
 * ユーザーの確認は行わない）。
 * streamerが共有のディレクトリに書いたファイルを、そのまま配る。
 *
 * @module
 */
import { json } from '../../../../../../lib/api';
import { getEnv } from '../../../../../../lib/env';
import { serveHlsFile } from '../../../../../../lib/hls-files';
import { countBody, startTimer, userAgentTag } from '../../../../../../lib/route-timing';
import { touchSessionThrottled } from '../../../../../../lib/touch-throttle';

export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ sessionId: string; file: string }>;
}

/**
 * 再生のプレイリストとセグメントを、streamerが書いた共有のディレクトリから、そのまま配る。
 * 成功のとき、セッションの放置の時計を更新する（一定の間隔でのみ）
 *
 * @returns 200・206（ファイルの内容。Rangeの指定による）、404
 *   `{ error: 'not_found' }`（ファイルがない）、そのほか`serveHlsFile`が返すエラーの応答
 */
export async function GET(request: Request, context: Context): Promise<Response> {
  const timer = startTimer('hls');
  timer.lap('auth');
  const { sessionId, file } = await context.params;
  const response = await serveHlsFile(
    getEnv().MIRUNE_HLS_DIR,
    sessionId,
    file,
    request.headers.get('range'),
  );
  timer.lap('file');
  if (response.status < 400) touchSessionThrottled(sessionId);
  if (response.status === 404) return json(404, { error: 'not_found' });
  response.headers.set('server-timing', timer.serverTiming());
  if (response.body === null) return response;
  // 返し終えるまでの時間を測る（利用者の端末の受信の速さも入る）。開始の直後（初期化ファイルと最初の数個のセグメント）と、
  // 遅いもの（0.5秒以上）だけをログに出す。端末のマーカー（ua）と応答の状態・Rangeも添え、同じセグメントを取り直し続ける端末を
  // 見分けられるようにする
  const early = file === 'init.mp4' || /^seg_0000[0-2]\.m4s$/.test(file);
  const body = response.body;
  const startedAt = performance.now();
  const ua = userAgentTag(request.headers.get('user-agent'));
  const range = request.headers.get('range');
  return new Response(
    countBody(body, ({ bytes, completed }) => {
      const transferMs = Math.round(performance.now() - startedAt);
      if (early || transferMs >= 500 || !completed) {
        timer.done({
          file,
          status: response.status,
          bytes,
          transferMs,
          completed,
          ua,
          ...(range === null ? {} : { range }),
        });
      }
    }),
    { status: response.status, headers: response.headers },
  );
}
