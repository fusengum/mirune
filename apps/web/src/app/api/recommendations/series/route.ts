/**
 * GET /api/recommendations/series：「よく見る」のシリーズを押したときの、回の一覧を返す。
 *
 * 呼び出せる人：ユーザーを選択した人（管理者・標準ユーザーとも）。
 *
 * @see docs/design/recommendations.md §9.1
 * @module
 */
import type { NextRequest } from 'next/server';
import { json, viewerRequired } from '../../../../lib/api';
import { getCurrentUser } from '../../../../lib/current-user';
import { getDb } from '../../../../lib/db';
import { parseProgramId } from '../../../../lib/keeps';
import { loadSeriesSheet } from '../../../../lib/recommendations';

export const dynamic = 'force-dynamic';

/**
 * 「よく見る」のシリーズを押したときのシートの中身。`ids`はカンマ区切りの
 * シリーズの番号（同じ番組としてまとめたシリーズ。10件まで）。再生できる回を新しい順に返す。全録のみの回も含む
 *
 * @param request 要求（`ids`クエリを読む）
 * @returns 200 シートの中身。400 `{ error: 'bad_request' }`（番号がない）。
 * 401 `{ error: 'viewer_required' }`。404 `{ error: 'not_found' }`
 */
export async function GET(request: NextRequest): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const ids = (request.nextUrl.searchParams.get('ids') ?? '')
    .split(',')
    .map(parseProgramId)
    .filter((id): id is number => id !== null)
    .slice(0, 10);
  if (ids.length === 0) return json(400, { error: 'bad_request' });
  const sheet = await loadSeriesSheet(getDb(), ids, user.id);
  if (sheet === null) return json(404, { error: 'not_found' });
  return json(200, sheet);
}
