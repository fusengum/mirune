/**
 * POST /api/setup/storages。確認の済んだディレクトリを保存先として登録する。
 *
 * 呼び出せる人：初期設定の途中のみ、ユーザーの選択を要しない（初期設定が完了したあとは409）。
 *
 * @module
 */
import { getDb } from '../../../../lib/db';
import { handleStorageAdd } from '../../../../lib/machine-requests';
import { requireSetupInProgress } from '../../../../lib/setup-state';

export const dynamic = 'force-dynamic';

/**
 * 確認の済んだディレクトリを保存先として登録する
 *
 * @returns 201 `{ id }`、400 `{ error }`（要求の形、または登録の内容が正しくない）、409
 *   `{ error: 'setup_completed' }`（初期設定が完了している）
 */
export async function POST(request: Request): Promise<Response> {
  const done = await requireSetupInProgress(getDb());
  if (done !== null) return done;
  return handleStorageAdd(request);
}
