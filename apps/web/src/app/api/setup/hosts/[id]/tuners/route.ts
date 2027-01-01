/**
 * PUT /api/setup/hosts/{id}/tuners。マシンのチューナーの一覧を置き換える。
 *
 * 呼び出せる人：初期設定の途中のみ、ユーザーの選択を要しない（初期設定が完了したあとは409）。
 *
 * @module
 */
import { json } from '../../../../../../lib/api';
import { getDb } from '../../../../../../lib/db';
import { replaceTuners, tunerListSchema } from '../../../../../../lib/setup';
import { requireSetupInProgress } from '../../../../../../lib/setup-state';

export const dynamic = 'force-dynamic';

/**
 * マシンのチューナーの一覧を置き換える（検出の結果から）
 *
 * @returns 200 `{ count }`、400 `{ error, issues }`（一覧の内容が正しくない）、400
 *   `{ error: 'bad_request' }`、404 `{ error: 'not_found' }`（マシンがない）、409
 *   `{ error: 'setup_completed' }`（初期設定が完了している）
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const done = await requireSetupInProgress(getDb());
  if (done !== null) return done;
  const id = Number((await params).id);
  if (!Number.isInteger(id) || id <= 0) return json(404, { error: 'not_found' });
  const body = tunerListSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const result = await replaceTuners(getDb(), id, body.data);
  if (!result.ok) {
    return json(result.error === 'not_found' ? 404 : 400, {
      error: result.error,
      issues: result.issues,
    });
  }
  return json(200, { count: result.count });
}
