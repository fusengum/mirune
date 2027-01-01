/**
 * ワーカーごとの変換の設定の保存。
 *
 * PUT /api/settings/encoding/workers/{id}。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../../../lib/api';
import { getDb } from '../../../../../../lib/db';
import { saveWorkerSettings, workerSaveSchema } from '../../../../../../lib/settings-encoding';
import { publishWorkerSettings } from '../../../../../../lib/signals';

export const dynamic = 'force-dynamic';

/**
 * ワーカーごとの設定を保存する。準備中のエンコーダーは保存できない。
 *
 * encoder（DBにつながらない）に渡す。Redisが落ちていても保存はできている（encoderの次の起動でcoordinatorがコピーする）。
 *
 * @returns 次の応答。
 * - 200 `{ settings, published }`（publishedはencoderへ渡せたか）
 * - 400 `{ error: 'bad_request' }`（本文が不正）
 * - 400 `{ error }`（準備中のエンコーダーは`not_ready`）
 * - 404 `{ error: 'not_found' }`
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const id = Number((await params).id);
  if (!Number.isInteger(id) || id <= 0) return json(404, { error: 'not_found' });
  const body = workerSaveSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const result = await saveWorkerSettings(getDb(), id, body.data);
  if (!result.ok) {
    return json(result.error === 'not_found' ? 404 : 400, { error: result.error });
  }
  // encoder（DBにつながらない）に渡す。Redisが落ちていても保存はできている（encoderの次の起動でcoordinatorがコピーする）
  let published = true;
  try {
    await publishWorkerSettings(result.name, result.settings);
  } catch {
    published = false;
  }
  return json(200, { settings: result.settings, published });
}
