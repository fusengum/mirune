/**
 * 録画の書き出し先（画面では「バックアップ先」）1つの変更と削除。
 *
 * PATCH・DELETE /api/settings/export/targets/{id}。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @see docs/design/export.md §8.1
 * @module
 */
import { handleExportDelete, handleExportUpdate } from '../../../../../../lib/export-settings';

export const dynamic = 'force-dynamic';

/**
 * 名前、対象、中身、ある方で代えるか、フォルダーの形、一時停止と再開を変える。
 *
 * @returns 次の応答。
 * - `handleExportUpdate()`が返す応答（200。本文が不正なら400、なければ404）
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  return handleExportUpdate(request, (await params).id);
}

/**
 * 削除する。バックアップ先のファイルと目印は残る。
 *
 * @returns 次の応答。
 * - `handleExportDelete()`が返す応答（200。なければ404）
 */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  return handleExportDelete((await params).id);
}
