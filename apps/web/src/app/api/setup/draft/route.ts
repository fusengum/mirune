/**
 * PUT /api/setup/draft。全録の下書きを保存する。
 *
 * 呼び出せる人：初期設定の途中のみ、ユーザーの選択を要しない（初期設定が完了したあとは409）。
 *
 * @module
 */
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { draftSaveSchema, saveDraft } from '../../../../lib/setup';
import { requireSetupInProgress } from '../../../../lib/setup-state';

export const dynamic = 'force-dynamic';

/**
 * 局ごとの全録の下書き（全録する局、期間、画質、残す時間帯、録画先）を保存する
 *
 * @returns 200 `{ step }`、400 `{ error: 'bad_request' }`、409
 *   `{ error: 'setup_completed' }`（初期設定が完了している）
 */
export async function PUT(request: Request): Promise<Response> {
  const done = await requireSetupInProgress(getDb());
  if (done !== null) return done;
  const body = draftSaveSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const state = await saveDraft(getDb(), body.data);
  return json(200, { step: state.step });
}
