/**
 * POST /api/status/convert-failures/{mediaId}/retry。失敗した変換をやり直す。
 *
 * 呼び出せる人：ユーザーの選択を要しない（標準ユーザーも行える）。
 *
 * @module
 */
import { json } from '../../../../../../lib/api';
import { parseMediaId, retryConvert } from '../../../../../../lib/convert-failures';
import { getDb } from '../../../../../../lib/db';
import { signalReconcile } from '../../../../../../lib/signals';

export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ mediaId: string }>;
}

/**
 * 失敗した変換をやり直す。変換待ちに戻し、突き合わせのシグナルを出す。
 * キューへの積み直しはcoordinatorが行う（通常の変換と同じジョブIDと優先度）。
 * すでに変換待ちか変換中なら200（何度押しても同じ）。DR（放送画質）が上書きされていれば409（gone）
 *
 * @returns 200 `{ requeued: boolean }`（やり直しを積んだらtrue、すでに待ち・変換中ならfalse）、400
 *   `{ error: 'bad_request' }`（番号の形が違う）、404 `{ error: 'not_found' }`、409
 *   `{ error: 'not_failed' | 'gone' }`（失敗していない、またはDRが上書きされた）
 */
export async function POST(request: Request, { params }: Context): Promise<Response> {
  const mediaId = parseMediaId((await params).mediaId);
  if (mediaId === null) return json(400, { error: 'bad_request' });

  const result = await retryConvert(getDb(), mediaId);
  switch (result.status) {
    case 'not_found':
      return json(404, { error: 'not_found' });
    case 'not_failed':
      return json(409, { error: 'not_failed' });
    case 'gone':
      return json(409, { error: 'gone' });
    case 'already':
      return json(200, { requeued: false });
    case 'requeued':
      signalReconcile();
      return json(200, { requeued: true });
  }
}
