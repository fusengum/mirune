/**
 * 音声の文字起こしの候補の問い合わせ。
 *
 * coordinatorが積む順と、設定の画面の「次に文字起こしする番組」が同じ問い合わせを使うように、ここに置く。
 * ジャンル（`isTranscriptTarget`）の絞り込みは、呼ぶ側が行う。
 *
 * @see docs/design/transcript-search.md §7.3
 * @module
 */
import { and, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { TRANSCRIPT_METHOD_VERSION } from '../domain/transcript-genres';
import type { Database } from './client';
import {
  channels,
  programMedia,
  programs,
  recordingCaptions,
  recordingTranscripts,
} from './schema';

/**
 * 文字起こしの候補を返す。
 *
 * 読めるファイルを持つ実体（変換済みが先、なければファイルで残るDR）を、録画ごとに1行にする。
 * 字幕のない録画が先、放送が新しい順に並べる。
 *
 * @param db 問い合わせ先のDB
 * @returns 候補の行。字幕（`cap`）と文字起こし（`tr`）の記録の列は、まだ記録がなければnull
 */
export async function listTranscriptCandidates(db: Database) {
  const c = recordingCaptions;
  const t = recordingTranscripts;
  const rows = await db
    .select({
      id: programMedia.id,
      recordingId: programMedia.recordingId,
      path: programMedia.path,
      storageId: programMedia.storageId,
      sizeBytes: programMedia.sizeBytes,
      genres: programs.genres,
      capStatus: c.status,
      capAttempt: c.attempt,
      capLineCount: c.lineCount,
      capOriginPts: c.originPts,
      trRecordingId: t.recordingId,
      trStatus: t.status,
      trAttempt: t.attempt,
      trMethodVersion: t.methodVersion,
      trSourceMediaId: t.sourceMediaId,
      trCaptionsAttempt: t.captionsAttempt,
      trUpdatedAt: t.updatedAt,
    })
    .from(programMedia)
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .leftJoin(c, eq(c.recordingId, programMedia.recordingId))
    .leftJoin(t, eq(t.recordingId, programMedia.recordingId))
    .where(
      and(
        isNull(programMedia.deletedAt),
        isNotNull(programMedia.path),
        isNotNull(programMedia.storageId),
        or(
          and(eq(programMedia.kind, 'converted'), eq(programMedia.status, 'ready')),
          and(
            eq(programMedia.kind, 'broadcast'),
            inArray(programMedia.status, ['recorded', 'copied']),
          ),
        ),
        // 行がない、待ち、失敗、前の手順で起こした録画、使った字幕が今と違う録画のみ
        or(
          isNull(t.recordingId),
          eq(t.status, 'queued'),
          eq(t.status, 'failed'),
          lt(t.methodVersion, TRANSCRIPT_METHOD_VERSION),
          and(
            eq(t.status, 'done'),
            sql`${t.captionsAttempt} is distinct from (case when ${c.status} <> 'queued' and ${c.lineCount} > 0 and ${c.originPts} is not null then ${c.attempt} end)`,
          ),
        ),
      ),
    )
    .orderBy(
      sql`case when coalesce(${c.lineCount}, 0) > 0 then 1 else 0 end`,
      desc(programs.startAt),
      desc(programs.id),
      sql`case when ${programMedia.kind} = 'converted' then 0 else 1 end`,
    );
  const seen = new Set<number>();
  return rows.filter((row) => {
    if (seen.has(row.recordingId)) return false;
    seen.add(row.recordingId);
    return true;
  });
}

/**
 * 設定の画面の「待ち」に入る録画か。coordinatorのbacklogの数え方と同じで、失敗して同じ実体のままのものは入らない。
 *
 * @param row {@link listTranscriptCandidates}の行のうち、文字起こしの記録と実体のid
 * @returns 待ちに入るならtrue
 */
export function needsTranscribe(row: {
  trStatus: string | null;
  trMethodVersion: number | null;
  trSourceMediaId: number | null;
  id: number;
}): boolean {
  if (row.trStatus === null || row.trStatus === 'queued') return true;
  return (
    (row.trMethodVersion ?? 0) < TRANSCRIPT_METHOD_VERSION ||
    (row.trStatus === 'failed' && row.trSourceMediaId !== row.id) ||
    row.trStatus === 'done'
  );
}
