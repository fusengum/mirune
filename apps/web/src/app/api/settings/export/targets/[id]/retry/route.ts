/**
 * 録画の書き出し先で失敗した番組の再実行。
 *
 * POST /api/settings/export/targets/{id}/retry。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @see docs/design/export.md §7.2
 * @module
 */
import { handleExportRetry } from '../../../../../../../lib/export-settings';

export const dynamic = 'force-dynamic';

/**
 * 失敗した番組を待ちに戻す。
 *
 * @returns 次の応答。
 * - `handleExportRetry()`が返す応答（200で`{ count }`。なければ404）
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  return handleExportRetry((await params).id);
}
