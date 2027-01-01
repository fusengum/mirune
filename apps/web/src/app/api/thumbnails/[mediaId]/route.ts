/**
 * GET /api/thumbnails/{mediaId}：変換版のサムネイル（JPEG）を返す。
 *
 * 呼び出せる人：ユーザーの選択は不要で、管理者・標準ユーザーとも呼べる（管理者のみの制限はない）。
 * @module
 */
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { getEnv } from '../../../../lib/env';
import { fileResponse } from '../../../../lib/file-response';
import { isInsideRootReal } from '../../../../lib/paths';
import { getThumbnailPath } from '../../../../lib/programs';

export const dynamic = 'force-dynamic';

/** ルートの引数 */
interface Context {
  params: Promise<{ mediaId: string }>;
}

/**
 * 変換版のサムネイル。場所はDBの値だけを使い、保存先の外を指していれば配らない
 *
 * @param request 要求（`range`ヘッダーを読む）
 * @param context ルートの引数（`params.mediaId`は実体の番号）
 * @returns 200・206 本文はJPEG。404 `{ error: 'not_found' }`
 */
export async function GET(request: Request, context: Context): Promise<Response> {
  const raw = (await context.params).mediaId;
  const mediaId = /^\d{1,15}$/.test(raw) ? Number(raw) : null;
  if (mediaId === null) return json(404, { error: 'not_found' });

  const path = await getThumbnailPath(getDb(), mediaId);
  if (path === null || !(await isInsideRootReal(getEnv().MIRUNE_ARCHIVE_ROOT, path))) {
    return json(404, { error: 'not_found' });
  }
  const response = await fileResponse(path, {
    contentType: 'image/jpeg',
    cacheControl: 'private, max-age=86400',
    range: request.headers.get('range'),
  });
  return response.status === 404 ? json(404, { error: 'not_found' }) : response;
}
