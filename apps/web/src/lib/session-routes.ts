/**
 * 再生セッションのAPIのハンドラー。
 *
 * `POST /api/playback/sessions/{sessionId}/touch`と`POST /api/playback/sessions/{sessionId}/end`の本体。
 * 呼び出せる人は、ユーザーの選択を要しない（LANとTailscaleから開いた利用者）。
 * webはworkerのstreamerへ中継するのみで、セッションの状態は持たない。
 *
 * @see docs/design/playback.md §2
 * @module
 */
import { sessionIdSchema } from '@mirune/shared/playback';
import { json } from './api';
import { getEnv } from './env';
import { endStreamerSession, touchStreamerSession } from './streamer';

/** route handlerに渡るコンテキスト */
interface Context {
  params: Promise<{ sessionId: string }>;
}

/**
 * touchとendの共通部分。セッションIDの形を確かめる（別のサイトからのPOSTはproxy.tsが断る）。
 *
 * @param context - route handlerのコンテキスト
 * @returns セッションID。形が違えば404の応答
 */
async function prepare(context: Context): Promise<{ sessionId: string } | Response> {
  const parsed = sessionIdSchema.safeParse((await context.params).sessionId);
  return parsed.success ? { sessionId: parsed.data } : json(404, { error: 'not_found' });
}

/**
 * まだ見ている、のシグナルをstreamerへ送る。セッションがなければ404（画面は再生を止めた表示にする）。
 *
 * @param request - リクエスト（使わない）
 * @param context - route handlerのコンテキスト
 * @returns 204（セッションは生きている）、404（セッションIDの形が違う、またはセッションがない。`{ error: 'not_found' }`）、
 *   502（streamerに届かない。`{ error: 'unavailable' }`）
 */
export async function handleTouch(request: Request, context: Context): Promise<Response> {
  const prepared = await prepare(context);
  if (prepared instanceof Response) return prepared;
  try {
    const alive = await touchStreamerSession(getEnv().MIRUNE_STREAMER_URL, prepared.sessionId);
    return alive ? new Response(null, { status: 204 }) : json(404, { error: 'not_found' });
  } catch {
    return json(502, { error: 'unavailable' });
  }
}

/**
 * 再生を終える。ページを閉じるときのsendBeaconからも呼ばれる（何度でも204）。
 *
 * @param request - リクエスト（使わない）
 * @param context - route handlerのコンテキスト
 * @returns 204（streamerに届かなかったときも204）、404（セッションIDの形が違う。`{ error: 'not_found' }`）
 */
export async function handleEnd(request: Request, context: Context): Promise<Response> {
  const prepared = await prepare(context);
  if (prepared instanceof Response) return prepared;
  try {
    await endStreamerSession(getEnv().MIRUNE_STREAMER_URL, prepared.sessionId);
  } catch {
    // streamerが落ちていれば、掃除はそちらの起動時と放置の時計がする
  }
  return new Response(null, { status: 204 });
}
