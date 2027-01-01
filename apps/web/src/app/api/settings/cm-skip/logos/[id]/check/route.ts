/**
 * 読み込んだロゴのデータの確かめ。
 *
 * POST /api/settings/cm-skip/logos/{id}/check。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../../../../lib/api';
import { startImportCheck } from '../../../../../../../lib/cm-skip';
import { getDb } from '../../../../../../../lib/db';
import { signalCmLogo, signalCmLogoCancel } from '../../../../../../../lib/signals';

export const dynamic = 'force-dynamic';

const parseId = (raw: string): number | null => (/^\d{1,15}$/.test(raw) ? Number(raw) : null);

/**
 * 読み込んだロゴのデータを録画に当てて確かめる。確かめ中にし、coordinatorに確かめを頼む。ロゴが録画の映像に収まらなければ400。
 *
 * @see docs/design/cm-detection.md §4.17
 *
 * @returns 次の応答。
 * - 202 `{ requested: true }`
 * - 400 `{ error: 'bad_fit', problem }`（problemは理由。ないこともある）
 * - 404 `{ error: 'not_found' }`
 * - 409 `{ error, problem? }`（確かめられない状態）
 * - 503 `{ error: 'not_requested' }`（シグナルを置けなかった）
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return json(404, { error: 'not_found' });
  const result = await startImportCheck(getDb(), id);
  if (!result.ok) {
    const status = result.error === 'not_found' ? 404 : result.error === 'bad_fit' ? 400 : 409;
    return json(status, {
      error: result.error,
      ...(result.problem === undefined ? {} : { problem: result.problem }),
    });
  }
  try {
    // 前に置いた中止のシグナルが残っていれば、すぐ止まってしまうので外す
    await signalCmLogoCancel(id, false);
    await signalCmLogo(id, 'check');
  } catch {
    return json(503, { error: 'not_requested' });
  }
  return json(202, { requested: true });
}
