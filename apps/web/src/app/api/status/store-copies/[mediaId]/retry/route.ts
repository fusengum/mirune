/**
 * POST /api/status/store-copies/{mediaId}/retry：DR（放送画質）のまま残す番組の、残せなかった（失敗した）処理をやり直す。
 *
 * 呼び出せる人：ユーザーの選択は不要で、管理者・標準ユーザーとも呼べる（変換のやり直し`/api/convert/{mediaId}/restart`と同じ）。
 *
 * @see docs/design/dr-store.md §16.2
 * @module
 */
import { json } from '../../../../../../lib/api';
import { parseMediaId } from '../../../../../../lib/convert-failures';
import { getDb } from '../../../../../../lib/db';
import { signalReconcile } from '../../../../../../lib/signals';
import { retryStoreCopy } from '../../../../../../lib/store-copy-status';

export const dynamic = 'force-dynamic';

/** ルートの引数 */
interface Context {
  params: Promise<{ mediaId: string }>;
}

/**
 * 失敗した行を待ちに戻し、突き合わせの合図を送る（coordinatorが積み直す）
 *
 * @param request 要求（使わない）
 * @param context ルートの引数（`params.mediaId`はDRの行の番号）
 * @returns 200 `{ requeued: true }`。400 `{ error: 'bad_request' }`。404 `{ error: 'not_found' }`。
 * 409 `{ error: 'not_failed' }`（失敗の状態ではない）または`{ error: 'gone' }`（上書き済み）
 */
export async function POST(request: Request, { params }: Context): Promise<Response> {
  const mediaId = parseMediaId((await params).mediaId);
  if (mediaId === null) return json(400, { error: 'bad_request' });
  const result = await retryStoreCopy(getDb(), mediaId);
  switch (result.status) {
    case 'not_found':
      return json(404, { error: 'not_found' });
    case 'not_failed':
      return json(409, { error: 'not_failed' });
    case 'gone':
      return json(409, { error: 'gone' });
    case 'requeued':
      signalReconcile();
      return json(200, { requeued: true });
  }
}
