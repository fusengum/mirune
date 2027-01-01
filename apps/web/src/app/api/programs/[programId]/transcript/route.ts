/**
 * GET /api/programs/{programId}/transcript。再生画面に出す音声の文字起こしを返す。
 *
 * 呼び出せる人：ユーザーの選択を要しない（読み取りのみ）。
 *
 * @see docs/design/playback.md §11.8
 * @module
 */
import type { NextRequest } from 'next/server';
import { json } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import { parseProgramId } from '../../../../../lib/keeps';
import { loadProgramTranscript } from '../../../../../lib/program-transcript';

export const dynamic = 'force-dynamic';

/**
 * 再生画面に出す音声の文字起こし。`variant`は再生している映像（broadcast・converted。
 * 既定はbroadcast）で、時刻をその実体のタイムラインの秒に直す。行のない番組は空
 *
 * @returns 200 `{ lines }`、400 `{ error: 'bad_request' }`（番組の番号の形が違う）
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ programId: string }> },
): Promise<Response> {
  const programId = parseProgramId((await params).programId);
  if (programId === null) return json(400, { error: 'bad_request' });
  const variant =
    request.nextUrl.searchParams.get('variant') === 'converted' ? 'converted' : 'broadcast';
  return json(200, { lines: await loadProgramTranscript(getDb(), programId, variant) });
}
