/**
 * POST /api/playback/sessions/{sessionId}/touch。再生のセッションがまだ使われていることを知らせる。
 *
 * 呼び出せる人：ユーザーの選択を要しない（LANとTailscaleから開いた利用者。
 * ユーザーの確認は行わない）。
 *
 * @module
 */
import { handleTouch } from '../../../../../../lib/session-routes';

export const dynamic = 'force-dynamic';

/**
 * まだ見ている、のシグナル。`handleTouch`と同じ
 *
 * @returns 204（セッションは生きている）、404（セッションがない。`{ error: 'not_found' }`）、
 *   502（streamerに届かない。`{ error: 'unavailable' }`）
 */
export const POST = handleTouch;
