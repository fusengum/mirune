/**
 * ロゴの状態の読み出しと削除。
 *
 * GET・DELETE /api/settings/cm-skip/logos/{id}。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../../../lib/api';
import { currentJobKind, deleteLogo, getLogo, toLogoJobView } from '../../../../../../lib/cm-skip';
import { getDb } from '../../../../../../lib/db';
import {
  cmLogoProgress,
  forgetCmLogoData,
  signalCmLogoCleanup,
} from '../../../../../../lib/signals';

export const dynamic = 'force-dynamic';

const parseId = (raw: string): number | null => (/^\d{1,15}$/.test(raw) ? Number(raw) : null);

interface Context {
  params: Promise<{ id: string }>;
}

/**
 * ロゴの状態、進み具合と待っている理由、場面、解析の数、確かめの結果を返す。進み具合はキュー（Redis）から読み、読めなくても状態は返す。
 *
 * @returns 次の応答。
 * - 200 `{ logo, job }`
 * - 404 `{ error: 'not_found' }`
 */
export async function GET(_request: Request, { params }: Context): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return json(404, { error: 'not_found' });
  const logo = await getLogo(getDb(), id);
  if (logo === null) return json(404, { error: 'not_found' });
  const kind = currentJobKind(logo.status);
  // 進み具合はキュー（Redis）から。読めなくても状態は返す
  const job = await toLogoJobView(
    getDb(),
    kind === null ? null : await cmLogoProgress(logo.id, kind, logo.attempt).catch(() => null),
  );
  return json(200, { logo, job });
}

/**
 * 作業中・使い終わったロゴを消す（使用中は消せない）。画像の片づけはcoordinatorに頼む（頼めなくても、突き合わせのたびに行のないディレクトリを片づける）。
 *
 * @returns 次の応答。
 * - 200 `{ deleted: true }`
 * - 404 `{ error: 'not_found' }`
 * - 409 `{ error: 'conflict' }`（使用中）
 */
export async function DELETE(request: Request, { params }: Context): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return json(404, { error: 'not_found' });
  const result = await deleteLogo(getDb(), id);
  if (!result.ok) return json(result.error === 'conflict' ? 409 : 404, { error: result.error });
  await forgetCmLogoData(id);
  // 画像の片づけはcoordinatorに頼む（頼めなくても、突き合わせのたびに行のないディレクトリを片づける）
  await signalCmLogoCleanup().catch((error: unknown) => {
    console.error('ロゴの画像の片づけを頼めなかった', error);
  });
  return json(200, { deleted: true });
}
