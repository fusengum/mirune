/**
 * 新しいバージョンの確認の間隔。
 *
 * PUT /api/settings/update/settings。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @see docs/design/release-update.md §7.5
 * @module
 */
import { writeSetting } from '@mirune/shared/db';
import { settingDefinitions } from '@mirune/shared/domain';
import { json } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';

export const dynamic = 'force-dynamic';

/**
 * 確認の間隔（時間）を保存する。coordinatorが1分ほどで反映する。
 *
 * @returns 200 `{ ok: true }`、400 `{ error: 'bad_request' }`
 */
export async function PUT(request: Request): Promise<Response> {
  const body = settingDefinitions['release.settings'].schema.safeParse(
    await request.json().catch(() => null),
  );
  if (!body.success) return json(400, { error: 'bad_request' });
  await writeSetting(getDb(), 'release.settings', body.data);
  return json(200, { ok: true });
}
