/**
 * ロゴの解析の開始。
 *
 * POST /api/settings/cm-skip/logos/{id}/scan。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../../../../lib/api';
import { scanRequestSchema, startScan } from '../../../../../../../lib/cm-skip';
import { getDb } from '../../../../../../../lib/db';
import { signalCmLogo, signalCmLogoCancel } from '../../../../../../../lib/signals';

export const dynamic = 'force-dynamic';

const parseId = (raw: string): number | null => (/^\d{1,15}$/.test(raw) ? Number(raw) : null);

/**
 * 矩形を検証して解析を始める。終われば確かめが続く。もう一度呼べば「範囲を選び直す」。
 *
 * @returns 次の応答。
 * - 202 `{ requested: true }`
 * - 400 `{ error: 'bad_request' }`（本文が不正）
 * - 400 `{ error: 'bad_rect', problem }`（矩形が決まりに外れる。problemは理由）
 * - 404 `{ error: 'not_found' }`
 * - 409 `{ error, problem? }`（解析を始められない状態）
 * - 503 `{ error: 'not_requested' }`（シグナルを置けなかった）
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return json(404, { error: 'not_found' });
  const body = scanRequestSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const result = await startScan(getDb(), id, body.data);
  if (!result.ok) {
    const status = result.error === 'not_found' ? 404 : result.error === 'bad_rect' ? 400 : 409;
    return json(status, {
      error: result.error,
      ...(result.problem === undefined ? {} : { problem: result.problem }),
    });
  }
  try {
    // 前に置いた中止のシグナルが残っていれば、すぐ止まってしまうので外す
    await signalCmLogoCancel(id, false);
    await signalCmLogo(id, 'scan');
  } catch {
    return json(503, { error: 'not_requested' });
  }
  return json(202, { requested: true });
}
