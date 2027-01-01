/**
 * DELETE /api/captures/{id}：キャプチャを削除する。
 *
 * 呼び出せる人：ユーザーを選択した人（管理者・標準ユーザーとも）。自分のキャプチャのみ削除できる。
 *
 * @see docs/design/capture.md §6
 * @module
 */
import { getCurrentUser } from '../../../../lib/current-user';
import { json, viewerRequired } from '../../../../lib/api';
import { deleteCaptureRow } from '../../../../lib/captures';
import { getDb } from '../../../../lib/db';
import { getEnv } from '../../../../lib/env';
import { deleteStreamerCapture } from '../../../../lib/streamer';

export const dynamic = 'force-dynamic';

/** ルートの引数 */
interface Context {
  params: Promise<{ id: string }>;
}

/**
 * キャプチャを削除する。行を消し、ファイルはstreamerに消してもらう。ファイルを消せなくても行は消す
 * （残ったファイルは場所をとるだけ。ログに残す）
 *
 * @param _request 要求（使わない）
 * @param context ルートの引数（`params.id`はキャプチャの番号）
 * @returns 204 本文なし。401 `{ error: 'viewer_required' }`。404 `{ error: 'not_found' }`
 */
export async function DELETE(_request: Request, context: Context): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const raw = (await context.params).id;
  const id = /^\d{1,15}$/.test(raw) ? Number(raw) : null;
  if (id === null) return json(404, { error: 'not_found' });
  const row = await deleteCaptureRow(getDb(), id, user.id);
  if (row === null) return json(404, { error: 'not_found' });
  try {
    await deleteStreamerCapture(getEnv().MIRUNE_STREAMER_URL, row.fileName);
  } catch (error) {
    console.error(`キャプチャのファイルを消せなかった（${row.fileName}）：${String(error)}`);
  }
  return new Response(null, { status: 204 });
}
