/**
 * 録画の書き出し先を追加するときの、すでにある番組の本数と大きさの見積もり。
 *
 * POST /api/settings/export/estimate。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @see docs/design/export.md §3.1
 * @module
 */
import { handleExportEstimate } from '../../../../../lib/export-settings';

export const dynamic = 'force-dynamic';

/**
 * 対象・中身・ある方で代えるかから、コピーする番組の本数と大きさを返す。
 *
 * @returns 次の応答。
 * - `handleExportEstimate()`が返す応答（200で`{ programs, bytes }`。本文が不正なら400）
 */
export async function POST(request: Request): Promise<Response> {
  return handleExportEstimate(request);
}
