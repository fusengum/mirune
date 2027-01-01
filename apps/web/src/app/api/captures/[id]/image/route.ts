/**
 * GET /api/captures/{id}/image：キャプチャの絵（JPEG）を返す。
 *
 * 呼び出せる人：ユーザーを選択した人（管理者・標準ユーザーとも）。自分のキャプチャのみ読める。
 *
 * @see docs/design/capture.md §6
 * @module
 */
import type { NextRequest } from 'next/server';
import { join } from 'node:path';
import { contentDisposition } from '@mirune/shared/download';
import { CAPTURE_DIR, captureFileSchema } from '@mirune/shared/playback';
import { getCurrentUser } from '../../../../../lib/current-user';
import { isCrossSite, json, viewerRequired } from '../../../../../lib/api';
import { captureFileName, getCapture } from '../../../../../lib/captures';
import { getDb } from '../../../../../lib/db';
import { getEnv } from '../../../../../lib/env';
import { fileResponse } from '../../../../../lib/file-response';
import { isInsideRootReal } from '../../../../../lib/paths';

export const dynamic = 'force-dynamic';

/** ルートの引数 */
interface Context {
  params: Promise<{ id: string }>;
}

/**
 * キャプチャの絵（JPEG）を返す。`?download=1`ならファイルとして渡す（別のサイトからの要求は断る）
 *
 * @param request 要求（`download`クエリと`range`ヘッダーを読む）
 * @param context ルートの引数（`params.id`はキャプチャの番号）
 * @returns 200・206 本文はJPEG。401 `{ error: 'viewer_required' }`。
 * 403 `{ error: 'cross_site' }`（ダウンロードのとき）。404 `{ error: 'not_found' }`（番号が不正、自分のものでない、ファイルがない）
 */
export async function GET(request: NextRequest, context: Context): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const raw = (await context.params).id;
  const id = /^\d{1,15}$/.test(raw) ? Number(raw) : null;
  if (id === null) return json(404, { error: 'not_found' });
  const download = request.nextUrl.searchParams.get('download') === '1';
  if (download && isCrossSite(request)) return json(403, { error: 'cross_site' });

  const row = await getCapture(getDb(), id, user.id);
  if (row === null || !captureFileSchema.safeParse(row.fileName).success) {
    return json(404, { error: 'not_found' });
  }
  const root = getEnv().MIRUNE_ARCHIVE_ROOT;
  const path = join(root, CAPTURE_DIR, row.fileName);
  if (!(await isInsideRootReal(root, path))) return json(404, { error: 'not_found' });
  const response = await fileResponse(path, {
    contentType: 'image/jpeg',
    // 同じ番号の絵は変わらない
    cacheControl: 'private, max-age=31536000, immutable',
    range: request.headers.get('range'),
    ...(download
      ? { headers: { 'content-disposition': contentDisposition(captureFileName(row)) } }
      : {}),
  });
  return response.status === 404 ? json(404, { error: 'not_found' }) : response;
}
