/**
 * POST /api/setup/hosts。チューナーのあるマシンを登録する。
 *
 * 呼び出せる人：初期設定の途中のみ、ユーザーの選択を要しない（初期設定が完了したあとは409）。
 *
 * @module
 */
import { handleHostCreate } from '../../../../lib/machine-requests';
import { getDb } from '../../../../lib/db';
import { requireSetupInProgress } from '../../../../lib/setup-state';

export const dynamic = 'force-dynamic';

/**
 * チューナーのあるマシンを登録する
 *
 * @returns 201 `{ id }`、400 `{ error }`（要求の形、または登録の内容が正しくない）、409
 *   `{ error: 'setup_completed' }`（初期設定が完了している）
 */
export async function POST(request: Request): Promise<Response> {
  const done = await requireSetupInProgress(getDb());
  if (done !== null) return done;
  return handleHostCreate(request);
}
