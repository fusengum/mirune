/**
 * 入れた字幕の字体の取り除き。
 *
 * DELETE /api/settings/caption-fonts/{kind}。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { captionFontKinds } from '@mirune/shared/domain';
import { json } from '../../../../../lib/api';
import { removeCaptionFont } from '../../../../../lib/caption-fonts';
import { getDb } from '../../../../../lib/db';

export const dynamic = 'force-dynamic';

/**
 * 入れた字幕の字体を取り除く（入っていなくても成功）。選んでいた人は同梱の字体で描く。
 *
 * @returns 次の応答。
 * - 200 `{ removed: <字体の種類> }`
 * - 404 `{ error: 'not_found' }`（{kind}が字体の種類にない）
 */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ kind: string }> },
): Promise<Response> {
  const { kind } = await params;
  const known = captionFontKinds.find((k) => k === kind);
  if (known === undefined) return json(404, { error: 'not_found' });
  await removeCaptionFont(getDb(), known);
  return json(200, { removed: known });
}
