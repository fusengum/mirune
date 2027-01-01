/**
 * GET /api/storyboards/{mediaId}/{sheet}：ストーリーボードの画像（サムネイルを並べた1枚）を返す。
 *
 * 呼び出せる人：ユーザーの選択は不要で、管理者・標準ユーザーとも呼べる（管理者のみの制限はない）。
 * @module
 */
import { json } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import { getEnv } from '../../../../../lib/env';
import { fileResponse } from '../../../../../lib/file-response';
import { getStoryboardSheetFile } from '../../../../../lib/storyboard-files';

export const dynamic = 'force-dynamic';

/** ルートの引数 */
interface Context {
  params: Promise<{ mediaId: string; sheet: string }>;
}

/**
 * ストーリーボードの画像（サムネイルを並べた1枚）。番号は数字だけ受け付け、場所はDBの値だけから作る
 *
 * @param request 要求（`range`ヘッダーを読む）
 * @param context ルートの引数（`params.mediaId`は実体の番号、`params.sheet`は画像の番号）
 * @returns 200・206 本文はJPEG。404 `{ error: 'not_found' }`
 */
export async function GET(request: Request, context: Context): Promise<Response> {
  const params = await context.params;
  if (!/^\d{1,15}$/.test(params.mediaId) || !/^\d{1,3}$/.test(params.sheet)) {
    return json(404, { error: 'not_found' });
  }
  const file = await getStoryboardSheetFile(
    getDb(),
    getEnv().MIRUNE_ARCHIVE_ROOT,
    Number(params.mediaId),
    Number(params.sheet),
  );
  if (file === null) return json(404, { error: 'not_found' });
  const response = await fileResponse(file, {
    contentType: 'image/jpeg',
    cacheControl: 'private, max-age=3600',
    range: request.headers.get('range'),
  });
  return response.status === 404 ? json(404, { error: 'not_found' }) : response;
}
