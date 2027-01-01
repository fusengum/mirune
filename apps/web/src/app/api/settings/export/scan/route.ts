/**
 * 録画の書き出し用の置き場所の、フォルダーの確認の依頼。
 *
 * POST /api/settings/export/scan。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @see docs/design/export.md §8.1
 * @module
 */
import { getActorId } from '../../../../../lib/current-user';
import { handleExportScan } from '../../../../../lib/export-settings';

export const dynamic = 'force-dynamic';

/**
 * 置き場所の直下のフォルダーの一覧と、それぞれの目印・マウント・空きの確認を頼む。結果は作業（`/api/setup/tasks/{id}`）を読む。
 *
 * @returns 次の応答。
 * - `handleExportScan()`が返す応答（202で作業の番号。積めなければ502）
 */
export async function POST(): Promise<Response> {
  return handleExportScan(await getActorId());
}
