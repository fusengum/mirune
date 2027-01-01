/**
 * 番組の録画（同じ録画の実体のまとまり）から、再生画面の「線」とダウンロードの録画ごとの見出しを作る。
 * 再生画面（programs.ts）と続きの位置の保存（watch-states.ts）が使う。DBのprogram_mediaとprogramsを読む。
 *
 * @see docs/design/split-recordings.md §3
 * @see docs/design/split-recordings.md §6.3
 * @see docs/design/split-recordings.md §6.5
 * @module
 */
import { and, asc, inArray, isNull } from 'drizzle-orm';
import { type Database, programMedia, programs } from '@mirune/shared/db';
import { isPlayableBroadcast, isRecordingBroadcast, isStoredBroadcast } from './media-states';
import { describeGaps } from './watch-messages';
import { type TimelinePartInput, type WatchTimeline, buildWatchTimeline } from './watch-timeline';

/** ダウンロードの録画1つ分（録画ごとの見出しで分ける。lib/download-options.ts） */
export interface DownloadPart {
  /** 録画を見分けるキー */
  key: string;
  /** 録画の開始時刻。分からなければnull */
  recordedFrom: Date | null;
  /** 録画の長さ（ミリ秒）。分からなければnull */
  durationMs: number | null;
  /** 変換済みの実体の番号 */
  converted: number | null;
  /** DR（放送画質）の実体の番号と、録画中か */
  broadcast: { mediaId: number; recording: boolean } | null;
}

/** program_mediaの1行（番組の映像の実体） */
export type MediaRow = typeof programMedia.$inferSelect;

/**
 * 再生できるDR（放送画質）の実体か
 *
 * @param row program_mediaの行
 * @returns 再生できるときはtrue
 */
export const isPlayableBroadcastRow = (row: MediaRow): boolean =>
  row.kind === 'broadcast' && row.deletedAt === null && isPlayableBroadcast(row.status);

/**
 * 再生できる変換済みの実体か
 *
 * @param row program_mediaの行
 * @returns 再生できるときはtrue
 */
export const isPlayableConverted = (row: MediaRow): boolean =>
  row.kind === 'converted' && row.deletedAt === null && row.status === 'ready' && row.path !== null;

/**
 * 録画（同じ録画の実体のまとまり）から、タイムラインの入力（CMの区間を除く）を作る
 *
 * @param partId 録画を見分けるキー
 * @param list 録画の実体
 * @returns タイムラインの入力
 */
export function toPartInput(partId: string, list: MediaRow[]): Omit<TimelinePartInput, 'cm'> {
  const broadcastPick = list.find(isPlayableBroadcastRow);
  const convertedPick = list.find(isPlayableConverted);
  const head = convertedPick ?? broadcastPick ?? list[0];
  return {
    key: partId,
    recordedFrom: head?.recordedFrom ?? null,
    recordedTo: head?.recordedTo ?? null,
    broadcast:
      broadcastPick === undefined
        ? null
        : {
            mediaId: broadcastPick.id,
            durationMs: broadcastPick.durationMs,
            recording: isRecordingBroadcast(broadcastPick.status),
            stored:
              isStoredBroadcast(broadcastPick.status) || broadcastPick.status === 'recording_file'
                ? 'copy'
                : broadcastPick.status === 'detached'
                  ? 'detached'
                  : null,
            expiresAt:
              isStoredBroadcast(broadcastPick.status) ||
              broadcastPick.status === 'recording_file' ||
              broadcastPick.status === 'detached'
                ? broadcastPick.expiresAt
                : broadcastPick.estimatedOverwriteAt,
          },
    converted:
      convertedPick === undefined
        ? null
        : {
            mediaId: convertedPick.id,
            durationMs: convertedPick.durationMs,
            expiresAt: convertedPick.expiresAt,
          },
  };
}

/**
 * 再生できる録画をすべて、ダウンロードの見出しの形にする（線から外れた録画も含む）
 *
 * @param inputs タイムラインの入力
 * @returns ダウンロードの録画ごとの見出し（録画の開始が早い順）
 */
export function toDownloadParts(inputs: readonly TimelinePartInput[]): DownloadPart[] {
  return inputs
    .filter((p) => p.broadcast !== null || p.converted !== null)
    .map((p, index) => ({ p, index }))
    .sort(
      (a, b) =>
        (a.p.recordedFrom?.getTime() ?? 0) - (b.p.recordedFrom?.getTime() ?? 0) ||
        a.index - b.index,
    )
    .map(({ p }) => ({
      key: p.key,
      recordedFrom: p.recordedFrom,
      durationMs: p.converted?.durationMs ?? p.broadcast?.durationMs ?? null,
      converted: p.converted?.mediaId ?? null,
      broadcast:
        p.broadcast === null
          ? null
          : { mediaId: p.broadcast.mediaId, recording: p.broadcast.recording === true },
    }));
}

/**
 * 番組の線（CMの区間は読まない）を、番組の番号の配列でまとめて作る。検索の場面の位置（docs/design/caption-search.md §6.1）に使う。
 * 再生できる録画が1つもない番組は入れない
 *
 * @param db DB
 * @param programIds 番組の番号
 * @returns 番組の番号ごとの線
 */
export async function loadProgramTimelines(
  db: Database,
  programIds: readonly number[],
): Promise<Map<number, WatchTimeline>> {
  const result = new Map<number, WatchTimeline>();
  if (programIds.length === 0) return result;
  const [programRows, media] = await Promise.all([
    db
      .select({
        id: programs.id,
        startAt: programs.startAt,
        endAt: programs.endAt,
        durationMs: programs.durationMs,
      })
      .from(programs)
      .where(inArray(programs.id, [...programIds])),
    db
      .select()
      .from(programMedia)
      .where(and(inArray(programMedia.programId, [...programIds]), isNull(programMedia.deletedAt)))
      .orderBy(asc(programMedia.recordedFrom), asc(programMedia.id)),
  ]);
  for (const program of programRows) {
    const parts = new Map<string, MediaRow[]>();
    for (const m of media) {
      if (m.programId !== program.id) continue;
      const id = `recording/${m.recordingId}`;
      parts.set(id, [...(parts.get(id) ?? []), m]);
    }
    const line = buildWatchTimeline(
      [...parts.entries()].map(([id, list]) => ({ ...toPartInput(id, list), cm: null })),
      program,
    );
    if (line !== null) result.set(program.id, line);
  }
  return result;
}

/**
 * 番組の線（CMの区間は読まない）。続きの位置の保存と、見終わったかの判定に使う（docs/design/split-recordings.md §6.3）。
 * 再生できる録画が1つもなければnull
 *
 * @param db DB
 * @param programId 番組の番号
 * @returns 線。なければnull
 */
export async function loadProgramTimeline(
  db: Database,
  programId: number,
): Promise<WatchTimeline | null> {
  return (await loadProgramTimelines(db, [programId])).get(programId) ?? null;
}

/**
 * 番組の詳細に出す、録画がない区間の文（再生画面のカードと同じ。docs/design/split-recordings.md §7.3）。
 * 録画が分かれていない（録画がない区間がない）番組はnull
 *
 * @param db DB
 * @param program 番組の番号と開始時刻
 * @returns 録画がない区間の文。なければnull
 */
export async function getProgramGapNote(
  db: Database,
  program: { id: number; startAt: Date },
): Promise<string | null> {
  const line = await loadProgramTimeline(db, program.id);
  return line === null ? null : describeGaps(line.gaps, program.startAt, line.offsetMs);
}
