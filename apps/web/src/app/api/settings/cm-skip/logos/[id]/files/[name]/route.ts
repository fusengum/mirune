/**
 * ロゴ作りの画像の配信。
 *
 * GET /api/settings/cm-skip/logos/{id}/files/{name}。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../../../../../lib/api';
import { logoFilePath } from '../../../../../../../../lib/cm-skip';
import { getDb } from '../../../../../../../../lib/db';
import { getEnv } from '../../../../../../../../lib/env';
import { fileResponse } from '../../../../../../../../lib/file-response';
import { isInsideRootReal } from '../../../../../../../../lib/paths';

export const dynamic = 'force-dynamic';

const parseId = (raw: string): number | null => (/^\d{1,15}$/.test(raw) ? Number(raw) : null);

/**
 * 候補の場面・ロゴの絵・確かめのサムネイルを返す。名前は決まった形だけ受け付け、保存先のディレクトリの外は配らない。Rangeに対応する。
 *
 * @returns 次の応答。
 * - 200・206 画像（PNGまたはJPEG。1日のprivateキャッシュ）
 * - 404 `{ error: 'not_found' }`（{id}が不正、名前が決まった形でない、ファイルがない）
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string; name: string }> },
): Promise<Response> {
  const { id: rawId, name } = await params;
  const id = parseId(rawId);
  if (id === null) return json(404, { error: 'not_found' });
  const path = await logoFilePath(getDb(), id, name);
  if (path === null || !(await isInsideRootReal(getEnv().MIRUNE_ARCHIVE_ROOT, path))) {
    return json(404, { error: 'not_found' });
  }
  const response = await fileResponse(path, {
    contentType: name.endsWith('.png') ? 'image/png' : 'image/jpeg',
    cacheControl: 'private, max-age=86400',
    range: request.headers.get('range'),
  });
  return response.status === 404 ? json(404, { error: 'not_found' }) : response;
}
