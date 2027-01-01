/**
 * CM解析するジャンルの設定。
 *
 * GET・PUT /api/settings/cm-skip/genres。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @see docs/design/cm-detection.md §4.23
 * @module
 */
import { json } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import {
  cmGenresSaveSchema,
  loadCmGenres,
  saveCmGenres,
} from '../../../../../lib/settings-cm-genres';
import { signalReconcile } from '../../../../../lib/signals';

export const dynamic = 'force-dynamic';

/**
 * CM解析するジャンル（ARIBの大分類のリスト）を返す。
 *
 * @returns 次の応答。
 * - 200 `loadCmGenres()`の値
 */
export async function GET(): Promise<Response> {
  return json(200, await loadCmGenres(getDb()));
}

/**
 * CM解析するジャンルを保存する。
 *
 * 選べない番号が混じっていれば何も書かない。通れば、外したジャンルの順番待ちを取り消してもらうため、突き合わせのシグナルを出す（数秒で片づく。シグナルが届かなくても、5分ごとの突き合わせが片づける）。解析し終えた番組の結果は残る。
 *
 * @returns 次の応答。
 * - 200 `{ saved: true, genres }`
 * - 400 `{ error: 'bad_request' }`（本文が不正、または選べない番号がある）
 */
export async function PUT(request: Request): Promise<Response> {
  const body = cmGenresSaveSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const genres = await saveCmGenres(getDb(), body.data);
  signalReconcile();
  return json(200, { saved: true, genres });
}
