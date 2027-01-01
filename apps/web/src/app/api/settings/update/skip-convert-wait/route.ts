/**
 * 画面からの更新の「待機せずに続行する」。
 *
 * POST /api/settings/update/skip-convert-wait（実行中の更新か復元の、変換の完了の待機をやめる依頼を記録する）。
 * 呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す。別のサイトからの要求も拒否する）。
 *
 * @see docs/design/release-update.md §7.3・§7.6
 * @module
 */
import { handleSkipConvertWait } from '../../../../../lib/update-requests';

export const dynamic = 'force-dynamic';

/**
 * 変換の完了の待機をやめる依頼を記録する。待機をやめるのは実行役で、数秒のうちに先へ進む。
 *
 * @param request - 依頼（本文は`{ taskId }`のJSON）
 * @returns 次の応答。
 * - `handleSkipConvertWait()`が返す応答（202で作業の番号、400、409）
 */
export async function POST(request: Request): Promise<Response> {
  return handleSkipConvertWait(request);
}
