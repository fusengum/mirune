/**
 * GET /api/playback/sessions/{sessionId}/status。再生のセッションのいまの状態を返す。
 *
 * 呼び出せる人：ユーザーの選択を要しない（LANとTailscaleから開いた利用者。
 * ユーザーの確認は行わない）。
 *
 * @module
 */
import { sessionIdSchema } from '@mirune/shared/playback';
import { json } from '../../../../../../lib/api';
import { getEnv } from '../../../../../../lib/env';
import { getStreamerSessionInfo } from '../../../../../../lib/streamer';

export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ sessionId: string }>;
}

/**
 * 再生中のセッションのいまの状態。録画中の番組では、読める範囲と生放送からの遅れが伸びていく
 *
 * @returns 200 streamerのセッションの状態、404 `{ error: 'not_found' }`（セッションIDの形が違う、
 *   またはセッションがない）、502 `{ error: 'unavailable' }`（streamerに届かない）
 */
export async function GET(_request: Request, context: Context): Promise<Response> {
  const parsed = sessionIdSchema.safeParse((await context.params).sessionId);
  if (!parsed.success) return json(404, { error: 'not_found' });
  try {
    const info = await getStreamerSessionInfo(getEnv().MIRUNE_STREAMER_URL, parsed.data);
    return info === null ? json(404, { error: 'not_found' }) : json(200, info);
  } catch {
    return json(502, { error: 'unavailable' });
  }
}
