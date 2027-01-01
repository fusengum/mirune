/**
 * 字幕を取り出すジャンルの設定。
 *
 * GET・PUT /api/settings/caption-search/genres。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @see docs/design/caption-search.md §2.6
 * @module
 */
import { json } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import {
  captionGenresSaveSchema,
  loadCaptionGenres,
  saveCaptionGenres,
} from '../../../../../lib/settings-caption-genres';
import { signalReconcile } from '../../../../../lib/signals';

export const dynamic = 'force-dynamic';

/**
 * 字幕を取り出すジャンル（ARIBの大分類のリスト）を返す。
 *
 * @returns 次の応答。
 * - 200 `loadCaptionGenres()`の値
 */
export async function GET(): Promise<Response> {
  return json(200, await loadCaptionGenres(getDb()));
}

/**
 * 字幕を取り出すジャンルを保存する。
 *
 * 選べない番号が混じっていれば何も書かない。通れば、外したジャンルの字幕を消し、足したジャンルの番組をさかのぼって取り出してもらうため、突き合わせのシグナルを出す（数秒で片づく。シグナルが届かなくても、5分ごとの突き合わせが行う）。
 *
 * @returns 次の応答。
 * - 200 `{ saved: true, genres }`
 * - 400 `{ error: 'bad_request' }`（本文が不正、または選べない番号がある）
 */
export async function PUT(request: Request): Promise<Response> {
  const body = captionGenresSaveSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const genres = await saveCaptionGenres(getDb(), body.data);
  signalReconcile();
  return json(200, { saved: true, genres });
}
