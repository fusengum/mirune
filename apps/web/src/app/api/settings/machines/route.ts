/**
 * マシンとチューナーの読み出し。
 *
 * GET /api/settings/machines。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { loadRecordingSettings } from '../../../../lib/settings-recording';

export const dynamic = 'force-dynamic';

/**
 * マシン、チューナー、保存先、局ごとの全録の割り当てを返す（表示のみ。登録は管理コマンドと初期設定ウィザード）。
 *
 * @returns 次の応答。
 * - 200 `{ hosts, tuners, storages, channels }`
 */
export async function GET(): Promise<Response> {
  const settings = await loadRecordingSettings(getDb());
  return json(200, {
    hosts: settings.hosts,
    tuners: settings.tuners,
    storages: settings.storages,
    channels: settings.channels.map((c) => ({
      id: c.id,
      name: c.name,
      timeshiftEnabled: c.timeshiftEnabled,
      ringStorageId: c.ringStorageId,
      ringDays: c.ringDays,
      measuredGbPerHour: c.measuredGbPerHour,
    })),
  });
}
