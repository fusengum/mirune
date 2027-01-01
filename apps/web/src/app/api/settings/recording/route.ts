/**
 * 全録の設定。
 *
 * GET・PUT /api/settings/recording。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { getActorId } from '../../../../lib/current-user';
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import {
  loadRecordingSettings,
  recordingSaveSchema,
  saveRecordingSettings,
} from '../../../../lib/settings-recording';
import { cancelMirakcConfig, signalMirakcConfig } from '../../../../lib/signals';

export const dynamic = 'force-dynamic';

/**
 * 全録の設定を読み出す。
 *
 * @returns 次の応答。
 * - 200 `loadRecordingSettings()`の値
 */
export async function GET(): Promise<Response> {
  return json(200, await loadRecordingSettings(getDb()));
}

/**
 * 保存する。台数が足りない構成は何も保存しない。mirakcの設定が変わるときはリビジョンを作り、今すぐ／メンテナンス時刻に反映を頼む（途切れは画面が事前に確認している）。
 *
 * @returns 次の応答。
 * - 200 `{ ...結果, enqueueFailed }`（enqueueFailedは反映の依頼を置けなかったか）
 * - 400 `{ error: 'bad_request' }`（本文が不正）
 * - 400 `{ error, issues }`（構成の決まりに外れる）
 */
export async function PUT(request: Request): Promise<Response> {
  const userId = await getActorId();
  const body = recordingSaveSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  let enqueueFailed = false;
  const result = await saveRecordingSettings(getDb(), userId, body.data, {
    enqueue: async (revisionId, scheduledAt) => {
      try {
        await signalMirakcConfig(revisionId, scheduledAt);
      } catch {
        enqueueFailed = true;
      }
    },
    cancel: cancelMirakcConfig,
  });
  if (!result.ok) return json(400, { error: result.error, issues: result.issues });
  return json(200, { ...result, enqueueFailed });
}
