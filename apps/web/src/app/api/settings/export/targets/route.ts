/**
 * 録画の書き出し先（画面では「バックアップ先」）の一覧と追加。
 *
 * GET・POST /api/settings/export/targets。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @see docs/design/export.md §8.1
 * @module
 */
import { json } from '../../../../../lib/api';
import { getActorId } from '../../../../../lib/current-user';
import { getDb } from '../../../../../lib/db';
import { handleExportCreate, loadExportSettings } from '../../../../../lib/export-settings';

export const dynamic = 'force-dynamic';

/**
 * 書き出し先の一覧（状態、空き、本数、確認の結果）と、番組の残し方を返す。
 *
 * @returns 次の応答。
 * - 200 `{ targets, storeMode }`
 */
export async function GET(): Promise<Response> {
  return json(200, await loadExportSettings(getDb(), new Date()));
}

/**
 * 書き出し先の追加を頼む。録画サーバーがフォルダーを確かめ直し、行を作って目印を書く。結果は作業（`/api/setup/tasks/{id}`）を読む。
 *
 * @returns 次の応答。
 * - `handleExportCreate()`が返す応答（202で作業の番号。本文が不正なら400、登録済みのフォルダーなら409）
 */
export async function POST(request: Request): Promise<Response> {
  return handleExportCreate(request, await getActorId());
}
