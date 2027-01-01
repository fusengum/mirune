/**
 * POST /api/playback/sessions/{sessionId}/end。再生のセッションを終える。
 *
 * 呼び出せる人：ユーザーの選択を要しない（LANとTailscaleから開いた利用者。
 * ユーザーの確認は行わない）。
 *
 * @module
 */
import { handleEnd } from '../../../../../../lib/session-routes';

export const dynamic = 'force-dynamic';

/**
 * 再生を終える。`handleEnd`と同じ。何度呼んでも204
 *
 * @returns 204（streamerに届かなかったときも204）、404（セッションIDの形が違う。`{ error: 'not_found' }`）
 */
export const POST = handleEnd;
