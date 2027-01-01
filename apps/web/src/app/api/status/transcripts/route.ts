/**
 * GET /api/status/transcripts。音声の文字起こしの状況を返す。
 *
 * 呼び出せる人：ユーザーの選択を要しない（標準ユーザーを含む誰でも。読み取りのみ）。
 *
 * @see docs/design/transcript-search.md §7.12
 * @module
 */
import type { NextRequest } from 'next/server';
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { webRedis } from '../../../../lib/signals';
import { loadTranscriptStatus, TRANSCRIPT_RECENT_MAX } from '../../../../lib/transcript-status';
import { TRANSCRIPT_RECENT_FIRST } from '../../../../lib/transcript-status-wire';

export const dynamic = 'force-dynamic';

/**
 * 音声の文字起こしの状況。全録の状態と同じく誰でも見られる。
 * 設定の画面が、画面を読み直さずに取得の進みや待ちの数を取り直すのに使う。
 * Redisを読めなければ`readable: false`。
 * `?recent=<件数>`は、最近完了した番組の一覧の件数（「もっと見る」で増やす。既定10、上限500）
 *
 * @returns 200 音声の文字起こしの状況
 */
export async function GET(request: NextRequest): Promise<Response> {
  const asked = Number(request.nextUrl.searchParams.get('recent'));
  const recent = Number.isInteger(asked) && asked > 0 ? asked : TRANSCRIPT_RECENT_FIRST;
  return json(
    200,
    await loadTranscriptStatus(
      getDb(),
      webRedis(),
      new Date(),
      Math.min(recent, TRANSCRIPT_RECENT_MAX),
    ),
  );
}
