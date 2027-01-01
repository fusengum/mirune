/**
 * 文字起こしのやり直し。
 *
 * POST /api/settings/transcripts/retry。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { z } from 'zod';
import { json } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import { requeueFailedTranscripts } from '../../../../../lib/settings-transcripts';
import { signalReconcile } from '../../../../../lib/signals';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({ recordingId: z.number().int().positive().optional() });

/**
 * 文字起こしに失敗した番組をやり直す（`transcripts requeue`と同じ処理）。`recordingId`があればその1本、なければ失敗した番組すべて。次の突き合わせでcoordinatorが積み直す（待ちの4件の決まりに従う）。
 *
 * @returns 次の応答。
 * - 200 `{ requeued }`（やり直す番組の数。なければ0）
 * - 400 `{ error: 'bad_request' }`（本文が不正）
 */
export async function POST(request: Request): Promise<Response> {
  const body = bodySchema.safeParse(await request.json().catch(() => ({})));
  if (!body.success) return json(400, { error: 'bad_request' });
  const requeued = await requeueFailedTranscripts(getDb(), body.data.recordingId ?? null);
  if (requeued > 0) signalReconcile();
  return json(200, { requeued });
}
