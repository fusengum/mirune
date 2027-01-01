/**
 * 文字起こしのモデルの取得のやり直し。
 *
 * POST /api/settings/transcripts/fetch-retry。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { redisKeys } from '@mirune/shared/queue';
import { json } from '../../../../../lib/api';
import { webRedis } from '../../../../../lib/signals';

export const dynamic = 'force-dynamic';

/** シグナルの期限（秒）。encoderが見つけなくても、いつまでも残さない */
const FETCH_RETRY_TTL_SECONDS = 600;

/**
 * 「もう一度取得する」。encoderへのシグナルをRedisに置く（webはasrに聞かない・頼まない）。encoderが見つけたら、asrにモデルの取得のやり直しを頼んでシグナルを消す。
 *
 * @see docs/design/transcript-search.md §7.12
 *
 * @returns 次の応答。
 * - 202 `{ requested: true }`
 * - 503 `{ error: 'unavailable' }`（Redisに置けなかった）
 */
export async function POST(): Promise<Response> {
  try {
    await webRedis().set(
      redisKeys.asrFetchRetry,
      String(Date.now()),
      'EX',
      FETCH_RETRY_TTL_SECONDS,
    );
  } catch {
    return json(503, { error: 'unavailable' });
  }
  return json(202, { requested: true });
}
