/**
 * GET /api/status/processing。処理の状況（変換・CMスキップ・残した番組のDR）を返す。
 *
 * 呼び出せる人：ユーザーの選択を要しない（標準ユーザーを含む誰でも。読み取りのみ）。
 *
 * @module
 */
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { loadProcessingStatus } from '../../../../lib/processing-status';

export const dynamic = 'force-dynamic';

/**
 * 処理の状況（変換・CMスキップ・残した番組のDR）。全録の状態と同じく誰でも見られる。
 * 「処理の状況」の画面が、画面を読み直さずに数字と進み具合を取り直すのに使う
 *
 * @returns 200 処理の状況（時刻はISO 8601の文字列）
 */
export async function GET(): Promise<Response> {
  return json(200, await loadProcessingStatus(getDb()));
}
