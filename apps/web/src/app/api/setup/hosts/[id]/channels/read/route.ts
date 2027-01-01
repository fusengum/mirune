/**
 * POST /api/setup/hosts/{id}/channels/read。マシンが受けられる局を読む作業を頼む。
 *
 * 呼び出せる人：初期設定の途中のみ、ユーザーの選択を要しない（初期設定が完了したあとは409）。
 *
 * @module
 */
import { getActorId } from '../../../../../../../lib/current-user';
import { getDb } from '../../../../../../../lib/db';
import { handleChannelsRead } from '../../../../../../../lib/machine-requests';
import { requireSetupInProgress } from '../../../../../../../lib/setup-state';

export const dynamic = 'force-dynamic';

/**
 * マシンが受けられる局を読む作業を頼む（何も書かない。手順3が前の検出の結果を読むのに使う）。
 * 結果は作業（tasks）を読む
 *
 * @returns 202 `{ taskId, enqueued: true }`（作業を積んだ。結果は作業を読む）、502
 *   `{ taskId, enqueued: false }`（作業を積めない）、400 `{ error: 'bad_request' }`、404
 *   `{ error: 'not_found' }`（マシンがない）、409
 *   `{ error: 'setup_completed' }`（初期設定が完了している）
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const userId = await getActorId();
  const done = await requireSetupInProgress(getDb());
  if (done !== null) return done;
  return handleChannelsRead(request, userId, (await params).id);
}
