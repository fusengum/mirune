/**
 * GET /api/programs/{programId}/captions。再生画面の「場面を探す」の検索。
 *
 * 呼び出せる人：ユーザーの選択を要しない（読み取りのみ）。
 *
 * @see docs/design/caption-search.md §7.2
 * @module
 */
import type { NextRequest } from 'next/server';
import type { CaptionLineSource } from '@mirune/shared/db';
import { json } from '../../../../../lib/api';
import { audioSearchAvailable } from '../../../../../lib/audio-search';
import { loadProgramScenes } from '../../../../../lib/caption-search';
import { getDb } from '../../../../../lib/db';
import { parseProgramId } from '../../../../../lib/keeps';
import { parseSearchTerms } from '../../../../../lib/search-query';

export const dynamic = 'force-dynamic';

/**
 * 再生画面の「場面を探す」。その番組の字幕と音声・テロップ（文字起こしを追加している環境のみ）
 * から、
 * 語のどれかを含む行をタイムラインの秒の順に返す（200場面まで。CMの区間は除く）。
 * `t`はタイムラインの秒（3秒手前に直す前）、`src`は出どころ（caption・audio・telop）。
 * 語がない・行のない番組は空
 *
 * @see docs/design/transcript-search.md §4
 * @returns 200 `{ scenes: { t, text, ranges, src }[] }`（検索語`q`がなければ空）、400
 *   `{ error: 'bad_request' }`（番組の番号の形が違う）
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ programId: string }> },
): Promise<Response> {
  const programId = parseProgramId((await params).programId);
  if (programId === null) return json(400, { error: 'bad_request' });
  const terms = parseSearchTerms(request.nextUrl.searchParams.get('q') ?? undefined);
  const sources: CaptionLineSource[] = (await audioSearchAvailable())
    ? ['caption', 'audio', 'telop']
    : ['caption'];
  const hits =
    terms.length === 0 ? [] : await loadProgramScenes(getDb(), programId, terms, sources);
  return json(200, {
    scenes: hits.map((h) => ({ t: h.lineSec, text: h.text, ranges: h.ranges, src: h.source })),
  });
}
