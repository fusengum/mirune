/**
 * GET /api/status。全録の状態を返す。
 *
 * 呼び出せる人：ユーザーの選択を要しない（標準ユーザーを含む誰でも。読み取りのみ）。
 *
 * @module
 */
import { json } from '../../../lib/api';
import { getDb } from '../../../lib/db';
import { loadRecordingStatus } from '../../../lib/status';

export const dynamic = 'force-dynamic';

/**
 * 全録の状態を返す
 *
 * @returns 200 全録の状態
 */
export async function GET(): Promise<Response> {
  return json(200, await loadRecordingStatus(getDb()));
}
