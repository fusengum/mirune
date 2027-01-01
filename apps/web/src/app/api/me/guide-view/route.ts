/**
 * PUT /api/me/guide-view。自分の番組表の表示を決める。
 *
 * 呼び出せる人：標準ユーザーを含む、ユーザーを選択した利用者（自分の分のみ変更する）。
 *
 * @module
 */
import { getCurrentUser } from '../../../../lib/current-user';
import { z } from 'zod';
import { guideScopes, guideWidths } from '@mirune/shared/db';
import { json, viewerRequired } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { setGuideView } from '../../../../lib/viewer-prefs';

export const dynamic = 'force-dynamic';

// どちらか片方でもよいが、空は受けない
const bodySchema = z
  .object({ scope: z.enum(guideScopes).optional(), width: z.enum(guideWidths).optional() })
  .refine((v) => v.scope !== undefined || v.width !== undefined);

/**
 * 自分の番組表の表示（局の範囲、局の列の幅）を決める（人ごと、どの端末でも同じ）。
 * どちらか片方だけでもよい
 *
 * @returns 200 `{ scope?, width? }`（受け取った項目のみ）、400 `{ error: 'bad_request' }`、401
 *   `{ error: 'viewer_required' }`（ユーザー未選択）
 */
export async function PUT(request: Request): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  await setGuideView(getDb(), user.id, body.data);
  return json(200, body.data);
}
