/**
 * テロップの読み取りの候補の問い合わせ。
 *
 * coordinatorが積む順と、設定の画面の「待っている番組の数」が同じ問い合わせを使うように、ここに置く。
 * ジャンル（`isTelopTarget`）の絞り込みは、呼ぶ側が行う。
 *
 * @see docs/design/transcript-search.md §8.3
 * @module
 */
import { and, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { TELOP_METHOD_VERSION } from '../domain/telop-genres';
import type { Database } from './client';
import { channels, cmAnalyses, programMedia, programs, recordingTelops } from './schema';

/**
 * テロップの読み取りの候補を返す。
 *
 * 読めるファイルを持つ実体（変換済みが先、なければファイルで残るDR）を、録画ごとに1行、放送が新しい順に並べる。
 * `cmPending`は、CM解析が待ち・実行中か（終わるまで積まない。ずっと出ている表示の割合を、CMを除いて数えるため）。
 *
 * @param db 問い合わせ先のDB
 * @returns 候補の行。読み取りの記録（`tr`で始まる列）は、まだ記録がなければnull
 */
export async function listTelopCandidates(db: Database) {
  const t = recordingTelops;
  const rows = await db
    .select({
      id: programMedia.id,
      recordingId: programMedia.recordingId,
      path: programMedia.path,
      storageId: programMedia.storageId,
      sizeBytes: programMedia.sizeBytes,
      genres: programs.genres,
      cmPending: sql<boolean>`exists (
        select 1 from ${cmAnalyses}
        where ${cmAnalyses.recordingId} = ${programMedia.recordingId}
          and ${cmAnalyses.status} in ('queued', 'running')
      )`,
      trRecordingId: t.recordingId,
      trStatus: t.status,
      trAttempt: t.attempt,
      trMethodVersion: t.methodVersion,
      trSourceMediaId: t.sourceMediaId,
      trUpdatedAt: t.updatedAt,
    })
    .from(programMedia)
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .innerJoin(channels, eq(channels.id, programs.channelId))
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
        // 行がない、待ち、失敗、前の手順で読んだ録画のみ
        or(
          isNull(t.recordingId),
          eq(t.status, 'queued'),
          eq(t.status, 'failed'),
          lt(t.methodVersion, TELOP_METHOD_VERSION),
        ),
      ),
    )
    .orderBy(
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
 * @param row {@link listTelopCandidates}の行のうち、読み取りの記録と実体のid
 * @returns 待ちに入るならtrue
 */
export function needsTelop(row: {
  trStatus: string | null;
  trMethodVersion: number | null;
  trSourceMediaId: number | null;
  id: number;
}): boolean {
  if (row.trStatus === null || row.trStatus === 'queued') return true;
  return (
    (row.trMethodVersion ?? 0) < TELOP_METHOD_VERSION ||
    (row.trStatus === 'failed' && row.trSourceMediaId !== row.id)
  );
}
