/**
 * POST /api/convert/{mediaId}/restart：取り消した変換をやり直す。
 *
 * 呼び出せる人：ユーザーの選択は不要で、管理者・標準ユーザーとも呼べる（管理者のみの制限はない）。
 * @module
 */
import { json } from '../../../../../lib/api';
import { restartConvert } from '../../../../../lib/convert-cancel';
import { parseMediaId } from '../../../../../lib/convert-failures';
import { getDb } from '../../../../../lib/db';
import { signalConvertRestart } from '../../../../../lib/signals';
import { loadStoreMode } from '../../../../../lib/store-mode';

export const dynamic = 'force-dynamic';

/** ルートの引数 */
interface Context {
  params: Promise<{ mediaId: string }>;
}

/**
 * 取り消した変換を始める。変換待ちに戻し、突き合わせのシグナルを出す：
 * キューへの積み直しはcoordinatorが行う。すでに変換待ちか変換中なら200（何度押しても同じ）。
 * DR（放送画質）が上書きされていれば409（gone）。DR（放送画質）のまま残す間は、変換を行わないので409（dr_store）
 * （始め直しても、次の突き合わせでまた取り下げられる。docs/design/dr-store.md §16.1）
 *
 * @param request 要求（使わない）
 * @param context ルートの引数（`params.mediaId`は実体の番号）
 * @returns 200 `{ requeued: boolean }`（すでに変換待ちか変換中なら`false`）。400 `{ error: 'bad_request' }`。
 * 404 `{ error: 'not_found' }`。409 `{ error: 'not_cancelled' }`（取り消していない）、`{ error: 'gone' }`、`{ error: 'dr_store' }`
 */
export async function POST(request: Request, { params }: Context): Promise<Response> {
  const mediaId = parseMediaId((await params).mediaId);
  if (mediaId === null) return json(400, { error: 'bad_request' });

  if ((await loadStoreMode(getDb())) === 'dr') return json(409, { error: 'dr_store' });
  const result = await restartConvert(getDb(), mediaId);
  switch (result.status) {
    case 'not_found':
      return json(404, { error: 'not_found' });
    case 'not_cancelled':
      return json(409, { error: 'not_cancelled' });
    case 'gone':
      return json(409, { error: 'gone' });
    case 'already':
      return json(200, { requeued: false });
    case 'requeued':
      await signalConvertRestart(mediaId);
      return json(200, { requeued: true });
  }
}
