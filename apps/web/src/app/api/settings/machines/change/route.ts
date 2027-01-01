/**
 * チューナーの一覧とマシンの変更。
 *
 * POST /api/settings/machines/change。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { getActorId } from '../../../../../lib/current-user';
import { json } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import { machineSaveSchema, saveMachineChange } from '../../../../../lib/settings-machines';
import { cancelMirakcConfig, signalMirakcConfig } from '../../../../../lib/signals';

export const dynamic = 'force-dynamic';

/**
 * チューナーの一覧の置き換え、マシンの削除を行う。台数が足りなくなる、設定を作れなくなる変更は何も保存しない。mirakcの設定が変わるときはリビジョンを作り、今すぐ／メンテナンス時刻に反映を頼む。
 *
 * `dryRun: true`なら保存せず、警告と「全録が途切れるか」だけを返す（確認の文に使う）。
 *
 * @returns 次の応答。
 * - 200 `{ ...結果, enqueueFailed }`（enqueueFailedは反映の依頼を置けなかったか）
 * - 400 `{ error: 'bad_request' }`（本文が不正）
 * - 400 `{ error, issues }`（変更の決まりに外れる）
 * - 404 `{ error: 'not_found', issues }`
 */
export async function POST(request: Request): Promise<Response> {
  const userId = await getActorId();
  const body = machineSaveSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  let enqueueFailed = false;
  const result = await saveMachineChange(getDb(), userId, body.data, {
    enqueue: async (revisionId, scheduledAt) => {
      try {
        await signalMirakcConfig(revisionId, scheduledAt);
      } catch {
        enqueueFailed = true;
      }
    },
    cancel: cancelMirakcConfig,
  });
  if (!result.ok) {
    return json(result.error === 'not_found' ? 404 : 400, {
      error: result.error,
      issues: result.issues,
    });
  }
  return json(200, { ...result, enqueueFailed });
}
