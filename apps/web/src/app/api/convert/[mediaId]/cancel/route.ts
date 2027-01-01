/**
 * POST /api/convert/{mediaId}/cancel：変換中・変換待ちの番組の変換を取り消す。
 *
 * 呼び出せる人：ユーザーの選択は不要で、管理者・標準ユーザーとも呼べる（管理者のみの制限はない）。
 * @module
 */
import { json } from '../../../../../lib/api';
import { cancelConvert } from '../../../../../lib/convert-cancel';
import { parseMediaId } from '../../../../../lib/convert-failures';
import { getDb } from '../../../../../lib/db';
import { signalConvertCancel } from '../../../../../lib/signals';

export const dynamic = 'force-dynamic';

/** ルートの引数 */
interface Context {
  params: Promise<{ mediaId: string }>;
}

/**
 * 変換中・変換待ちの番組の変換を取り消す（変換はこのMirune全体のリソースを使うため）。
 * 行を取り消しにしたあと、停止のシグナルと突き合わせのシグナルを出す：実行中の変換はencoderが数秒で止め、
 * 待ちのジョブはcoordinatorが取り除く。すでに取り消してあれば200（何度押しても同じ）。
 * 変換の途中でなければ409（not_cancellable）
 *
 * @param request 要求（使わない）
 * @param context ルートの引数（`params.mediaId`は実体の番号）
 * @returns 200 `{ cancelled: boolean }`（すでに取り消してあれば`false`）。400 `{ error: 'bad_request' }`。
 * 404 `{ error: 'not_found' }`。409 `{ error: 'not_cancellable' }`
 */
export async function POST(request: Request, { params }: Context): Promise<Response> {
  const mediaId = parseMediaId((await params).mediaId);
  if (mediaId === null) return json(400, { error: 'bad_request' });

  const result = await cancelConvert(getDb(), mediaId);
  switch (result.status) {
    case 'not_found':
      return json(404, { error: 'not_found' });
    case 'not_cancellable':
      return json(409, { error: 'not_cancellable' });
    case 'already':
      return json(200, { cancelled: false });
    case 'cancelled':
      await signalConvertCancel(mediaId);
      return json(200, { cancelled: true });
  }
}
