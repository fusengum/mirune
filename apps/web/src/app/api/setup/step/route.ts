/**
 * PUT /api/setup/step。いま開いている手順を覚える。
 *
 * 呼び出せる人：初期設定の途中のみ、ユーザーの選択を要しない（初期設定が完了したあとは409）。
 *
 * @module
 */
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { saveStep } from '../../../../lib/setup';
import { z } from 'zod';
import { requireSetupInProgress } from '../../../../lib/setup-state';

export const dynamic = 'force-dynamic';

const schema = z.object({ step: z.number().int().min(1).max(8) });

/**
 * いま開いている手順を覚える（途中でやめても続きから進める）
 *
 * @returns 200 `{ step, reached }`、400 `{ error: 'bad_request' }`、409
 *   `{ error: 'setup_completed' }`（初期設定が完了している）
 */
export async function PUT(request: Request): Promise<Response> {
  const done = await requireSetupInProgress(getDb());
  if (done !== null) return done;
  const body = schema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const state = await saveStep(getDb(), body.data.step);
  return json(200, { step: state.step, reached: state.reached });
}
