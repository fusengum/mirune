/**
 * GET /api/version：このサーバーの画面のビルドとバージョンを返す。
 *
 * 呼び出せる人：LANとTailscaleから開けるすべての端末（ユーザーの選択は不要）。
 * @module
 */
import { APP_BUILD } from '../../../lib/app-update';
import { json } from '../../../lib/api';
import { APP_VERSION } from '../../../lib/app-version';

export const dynamic = 'force-dynamic';

/**
 * このサーバーの画面のビルドの識別子と、Miruneのバージョン。`build`は、開いたままの画面が、新しいビルドが
 * 配備されたかを確かめる印で、同じバージョンの作り直しでも変わる
 *
 * @returns 200 `{ build, version }`
 */
export function GET(): Response {
  return json(200, { build: APP_BUILD, version: APP_VERSION });
}
