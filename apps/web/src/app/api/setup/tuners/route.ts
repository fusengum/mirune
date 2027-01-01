/**
 * PUT /api/setup/tuners。チューナーの用途と構成を保存する。
 *
 * 呼び出せる人：初期設定の途中のみ、ユーザーの選択を要しない（初期設定が完了したあとは409）。
 *
 * @module
 */
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { rolesSaveSchema, saveRoles } from '../../../../lib/setup';
import { requireSetupInProgress } from '../../../../lib/setup-state';

export const dynamic = 'force-dynamic';

/**
 * チューナーの用途と、最低限残す台数、構成（予約・視聴をMiruneが用意するか）を保存する
 *
 * @returns 200 `{ ok: true }`、400 `{ error: 'bad_request' }`、409
 *   `{ error: 'setup_completed' }`（初期設定が完了している）
 */
export async function PUT(request: Request): Promise<Response> {
  const done = await requireSetupInProgress(getDb());
  if (done !== null) return done;
  const body = rolesSaveSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  await saveRoles(getDb(), body.data);
  return json(200, { ok: true });
}
