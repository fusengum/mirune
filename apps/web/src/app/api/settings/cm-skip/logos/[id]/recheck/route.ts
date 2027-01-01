/**
 * ロゴの確かめ直し。
 *
 * POST /api/settings/cm-skip/logos/{id}/recheck。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../../../../lib/api';
import { recheckRequestSchema, startRecheck } from '../../../../../../../lib/cm-skip';
import { getDb } from '../../../../../../../lib/db';
import { signalCmLogo, signalCmLogoCancel } from '../../../../../../../lib/signals';

export const dynamic = 'force-dynamic';

const parseId = (raw: string): number | null => (/^\d{1,15}$/.test(raw) ? Number(raw) : null);

/**
 * 確かめの1本を、選んだ録画に入れ替えて確かめ直す（「ほかの録画で確かめる」）。結果の確認のときのみ。
 *
 * @see docs/design/cm-detection.md §4.19
 *
 * @returns 次の応答。
 * - 202 `{ requested: true }`
 * - 400 `{ error: 'bad_request' }`（本文が不正）
 * - 400 `{ error: 'bad_target' }`（入れ替える1本が解析に使った録画・結果にない録画）
 * - 404 `{ error: 'not_found' }`
 * - 409 `{ error }`（代わりの録画が使えないときは`no_recording`など）
 * - 503 `{ error: 'not_requested' }`（シグナルを置けなかった）
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return json(404, { error: 'not_found' });
  const body = recheckRequestSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const result = await startRecheck(getDb(), id, body.data, new Date());
  if (!result.ok) {
    const status = result.error === 'not_found' ? 404 : result.error === 'bad_target' ? 400 : 409;
    return json(status, { error: result.error });
  }
  try {
    // 前に置いた中止のシグナルが残っていれば、すぐ止まってしまうので外す
    await signalCmLogoCancel(id, false);
    await signalCmLogo(id, 'recheck');
  } catch {
    return json(503, { error: 'not_requested' });
  }
  return json(202, { requested: true });
}
