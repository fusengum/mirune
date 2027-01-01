/**
 * 番組の音声の文字起こしの行を読み、再生画面の「タイムラインの秒」にそろえる。DBのcaption_lines・recording_transcripts・recordingsを読む。
 *
 * @see docs/design/playback.md §11.8
 * @module
 */
import { and, asc, eq } from 'drizzle-orm';
import { type Database, captionLines, recordingTranscripts, recordings } from '@mirune/shared/db';
import { loadPlayOrigins, sceneLineSec } from './caption-search';
import { loadProgramTimelines } from './program-timeline';
import type { TranscriptLine } from './transcript-lines';
import type { VariantKind } from './watch-timeline';

/**
 * 番組の音声の文字起こしの行を、タイムラインの秒の順に返す（再生画面に出す）。
 * 時刻は`wanted`の実体（なければもう一方）の再生の原点で直す。線に入らない行は除く。行がなければ空
 *
 * @param db DB
 * @param programId 番組の番号
 * @param wanted 再生する映像（DRか変換済みか）
 * @returns タイムラインの秒と文字の行
 */
export async function loadProgramTranscript(
  db: Database,
  programId: number,
  wanted: VariantKind,
): Promise<TranscriptLine[]> {
  const rows = await db
    .select({
      recordingId: captionLines.recordingId,
      startMs: captionLines.startMs,
      text: captionLines.text,
      originPts: recordingTranscripts.originPts,
    })
    .from(captionLines)
    .innerJoin(recordings, eq(recordings.id, captionLines.recordingId))
    .innerJoin(recordingTranscripts, eq(recordingTranscripts.recordingId, captionLines.recordingId))
    .where(and(eq(recordings.programId, programId), eq(captionLines.source, 'audio')))
    .orderBy(asc(captionLines.recordingId), asc(captionLines.startMs), asc(captionLines.id));
  if (rows.length === 0) return [];
  const timeline = (await loadProgramTimelines(db, [programId])).get(programId);
  if (timeline === undefined) return [];
  const playOrigins = await loadPlayOrigins(db, [timeline]);
  const lines: TranscriptLine[] = [];
  for (const row of rows) {
    const t = sceneLineSec(timeline, row, (mediaId) => playOrigins.get(mediaId) ?? null, wanted);
    if (t !== null) lines.push({ t, text: row.text });
  }
  return lines.sort((a, b) => a.t - b.t);
}
