/**
 * 番組の残し方（変換して残す／DR（放送画質）のまま残す）。
 *
 * PUT /api/settings/store-mode。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 * これから放送が終了する番組に適用する。全録の設定は変わらないので、反映も途切れもない（`docs/design/dr-store.md` §6）。
 *
 * @module
 */
import { writeSetting } from '@mirune/shared/db';
import { z } from 'zod';
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { signalReconcile } from '../../../../lib/signals';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({ mode: z.enum(['convert', 'dr']) });

/**
 * 保存し、突き合わせの合図を送る（変換とコピーの対象を決め直してもらう）。
 *
 * @param request - 本文は`{ mode: 'convert' | 'dr' }`
 * @returns 次の応答。
 * - 200 `{ mode }`
 * - 400 `{ error: 'bad_request' }`（本文が不正）
 */
export async function PUT(request: Request): Promise<Response> {
  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  await writeSetting(getDb(), 'store.mode', body.data.mode);
  signalReconcile();
  return json(200, { mode: body.data.mode });
}
