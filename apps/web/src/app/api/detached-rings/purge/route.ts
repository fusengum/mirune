/**
 * POST /api/detached-rings/purge：全録から外した局の放送画質を、今すぐ削除するよう頼む。
 *
 * 呼び出せる人：管理者のみ（proxy.tsが`/api/detached-rings`以下を管理者に限る）。
 * @module
 */
import { z } from 'zod';
import { countRingWaits, listRingWaits } from '@mirune/shared/db';
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { signalPurgeDetached } from '../../../../lib/signals';

export const dynamic = 'force-dynamic';

/** 要求の本文 */
const bodySchema = z.object({
  /** mirakcのサービスID。nullか省略で、全録から外したすべての局 */
  serviceId: z.number().int().positive().nullable().optional(),
});

/**
 * 全録から外した局の放送画質を、期間を待たずに今すぐ削除するよう頼む（取り消せない）。
 * 削除は録画サーバーのworkerが行い、ここは依頼を積むだけ。結果は一覧（GET /api/detached-rings）で確かめる。
 * リングを元にした変換・コピーを待っている番組があれば、済むまで受け付けない（409。workerも削除の直前に確かめる）。
 *
 * @param request 要求（本文は`{ serviceId?: number | null }`。省略か`null`で全局）
 * @returns 202 `{ requested: true }`。400 `{ error: 'bad_request' }`。
 * 409 `{ error: 'ring_in_use', waiting }`（待っている番組の数）。502 `{ error: 'unavailable' }`（依頼を積めない）
 */
export async function POST(request: Request): Promise<Response> {
  const body = bodySchema.safeParse(await request.json().catch(() => ({})));
  if (!body.success) return json(400, { error: 'bad_request' });
  const waits = await listRingWaits(getDb(), { serviceId: body.data.serviceId ?? null });
  if (waits.length > 0) {
    return json(409, { error: 'ring_in_use', waiting: countRingWaits(waits) });
  }
  try {
    await signalPurgeDetached(body.data.serviceId ?? null);
  } catch {
    return json(502, { error: 'unavailable' });
  }
  return json(202, { requested: true });
}
