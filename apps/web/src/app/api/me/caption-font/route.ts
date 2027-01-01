/**
 * PUT /api/me/caption-font。自分の字幕の字体を選ぶ。
 *
 * 呼び出せる人：標準ユーザーを含む、ユーザーを選択した利用者（自分の分のみ変更する）。
 *
 * @module
 */
import { z } from 'zod';
import { captionFontChoices } from '@mirune/shared/domain';
import { json, viewerRequired } from '../../../../lib/api';
import { listInstalledCaptionFonts, setCaptionFontChoice } from '../../../../lib/caption-fonts';
import { getCurrentUser } from '../../../../lib/current-user';
import { getDb } from '../../../../lib/db';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({ captionFont: z.enum(captionFontChoices) });

/**
 * 自分の字幕の字体を選ぶ（人ごと）。入っていない字体は409
 *
 * @returns 200 `{ captionFont }`、400 `{ error: 'bad_request' }`、401
 *   `{ error: 'viewer_required' }`（ユーザー未選択）、409
 *   `{ error: 'not_installed' }`（入っていない字体）
 */
export async function PUT(request: Request): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const db = getDb();
  const choice = body.data.captionFont;
  if (choice !== 'bundled') {
    const installed = await listInstalledCaptionFonts(db);
    if (!installed.some((f) => f.kind === choice)) return json(409, { error: 'not_installed' });
  }
  await setCaptionFontChoice(db, user.id, choice);
  return json(200, { captionFont: choice });
}
