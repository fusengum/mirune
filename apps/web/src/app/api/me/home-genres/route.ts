/**
 * PUT /api/me/home-genres。イマーシブのホームの「ジャンルから選択する」に出すジャンルと順を保存する。
 *
 * 呼び出せる人：標準ユーザーを含む、ユーザーを選択した利用者（自分の分のみ変更する）。
 *
 * @see docs/design/immersive-mode.md §15
 * @module
 */
import { getCurrentUser } from '../../../../lib/current-user';
import { json, viewerRequired } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { homeGenresSaveSchema, setHomeGenres } from '../../../../lib/home-genres';

export const dynamic = 'force-dynamic';

/**
 * 出すジャンルを保存する。`genres`は大分類の番号を並べる順に、nullは自動
 *
 * @param request `{ genres: number[] | null }`
 * @returns 200 `{ genres }`（保存したあとの設定）、400 `{ error: 'bad_request' }`、401
 *   `{ error: 'viewer_required' }`（ユーザー未選択）
 */
export async function PUT(request: Request): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const body = homeGenresSaveSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  return json(200, { genres: await setHomeGenres(getDb(), user.id, body.data.genres) });
}
