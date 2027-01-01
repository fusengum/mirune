/**
 * POST /api/setup/storages/auto。録画先と変換済みの保存先を自動で登録する。
 *
 * 呼び出せる人：初期設定の途中のみ、ユーザーの選択を要しない（初期設定が完了したあとは409）。
 *
 * @module
 */
import { z } from 'zod';
import { getActorId } from '../../../../../lib/current-user';
import { json } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import { getEnv } from '../../../../../lib/env';
import { ensureSetupStorages } from '../../../../../lib/setup';
import { signalSetupTask } from '../../../../../lib/signals';
import { requireSetupInProgress } from '../../../../../lib/setup-state';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({ retry: z.boolean().optional() });

/**
 * 録画先と変換済みの保存先を、インストーラーが用意したディレクトリそのもので自動で登録する。
 * 何度呼んでもよい。画面は、確認中のあいだ数秒ごとに呼び、
 * 登録済み・書き込めない・確認できないを受け取る
 *
 * @returns 200 登録の状態（`ensureSetupStorages`の結果）、400 `{ error: 'bad_request' }`、409
 *   `{ error: 'setup_completed' }`（初期設定が完了している）
 */
export async function POST(request: Request): Promise<Response> {
  const userId = await getActorId();
  const done = await requireSetupInProgress(getDb());
  if (done !== null) return done;
  const body = bodySchema.safeParse(await request.json().catch(() => ({})));
  if (!body.success) return json(400, { error: 'bad_request' });
  const env = getEnv();
  const view = await ensureSetupStorages(
    getDb(),
    userId,
    { ring: env.MIRUNE_RING_ROOT, archive: env.MIRUNE_ARCHIVE_ROOT },
    { enqueue: signalSetupTask },
    { retry: body.data.retry === true },
  );
  return json(200, view);
}
