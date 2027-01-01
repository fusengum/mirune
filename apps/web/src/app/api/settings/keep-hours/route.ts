/**
 * 「残す時間帯」の設定。
 *
 * GET・PUT /api/settings/keep-hours。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import {
  keepHoursSaveSchema,
  loadRecordingSettings,
  saveKeepHours,
} from '../../../../lib/settings-recording';

export const dynamic = 'force-dynamic';

/**
 * 残す時間帯（局×24時間）を、局ごとの全録の状態とともに返す。
 *
 * @returns 次の応答。
 * - 200 `{ channels }`（局のid・名前・種類・番号・全録の設定・残す時間帯・実測の容量など）
 */
export async function GET(): Promise<Response> {
  const settings = await loadRecordingSettings(getDb());
  return json(200, {
    channels: settings.channels.map((c) => ({
      id: c.id,
      name: c.name,
      type: c.type,
      number: c.number,
      transportGroup: c.transportGroup,
      timeshiftEnabled: c.timeshiftEnabled,
      keepHoursMask: c.keepHoursMask,
      ringDays: c.ringDays,
      quality: c.quality,
      retentionDays: c.retentionDays,
      measuredGbPerHour: c.measuredGbPerHour,
    })),
  });
}

/**
 * 保存する。全録の設定は変わらないので反映はない。
 *
 * @returns 次の応答。
 * - 200 `{ updated }`
 * - 400 `{ error: 'bad_request' }`（本文が不正）
 */
export async function PUT(request: Request): Promise<Response> {
  const body = keepHoursSaveSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const updated = await saveKeepHours(getDb(), body.data);
  return json(200, { updated });
}
