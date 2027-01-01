/**
 * ロゴを使う・前のロゴに戻す。
 *
 * POST /api/settings/cm-skip/logos/{id}/activate。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../../../../lib/api';
import { activateLogo } from '../../../../../../../lib/cm-skip';
import { getDb } from '../../../../../../../lib/db';
import { signalCmLogo } from '../../../../../../../lib/signals';

export const dynamic = 'force-dynamic';

const parseId = (raw: string): number | null => (/^\d{1,15}$/.test(raw) ? Number(raw) : null);

/**
 * このロゴを使う・前のロゴに戻す。ロゴのデータはcoordinatorがencoderの読む場所に置き直す（置けなくても、coordinatorの起動時に置く）。
 *
 * @returns 次の応答。
 * - 200 `{ activated: true, published }`（publishedはcoordinatorへのシグナルを置けたか）
 * - 404 `{ error: 'not_found' }`
 * - 409 `{ error }`（「合っていません」のロゴなど、使えない状態）
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return json(404, { error: 'not_found' });
  const result = await activateLogo(getDb(), id, new Date());
  if (!result.ok) return json(result.error === 'not_found' ? 404 : 409, { error: result.error });
  let published = true;
  try {
    await signalCmLogo(id, 'publish');
  } catch {
    published = false;
  }
  return json(200, { activated: true, published });
}
