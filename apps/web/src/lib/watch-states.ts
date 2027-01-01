/**
 * 人ごと・番組ごとの続きの位置の保存と読み出し（DBの`watch_states`・`watch_events`）。
 *
 * 再生画面は録画（記録）の頭からの秒を報せ、ここで放送の時間軸に直して保存する。位置の持ち方は`watch-resume.ts`を参照。
 *
 * @see docs/design/playback.md §10
 * @module
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  type Database,
  type WatchEntry,
  programMedia,
  programs,
  watchEvents,
  watchStates,
} from '@mirune/shared/db';
import { isRecordingBroadcast } from './media-states';
import { loadProgramTimeline } from './program-timeline';
import { toLineSec } from './watch-timeline';
import {
  type StoredWatch,
  type WatchBasis,
  type WatchProgress,
  decideWatchSave,
  progressOf,
  recordOffsetMs,
} from './watch-resume';

/**
 * 報せられた録画の位置を、番組のタイムラインの上の位置と判定の物差しにする。
 * 録画の秒 → タイムラインの秒、全長はタイムラインの全長（最初の録画の終わりで見終わったことにしない）。
 * タイムラインから外れた録画（前の録画にすっぽり入る）は、その録画だけの物差しで判定する
 *
 * @see docs/design/split-recordings.md §6.3
 * @param db DB
 * @param mediaId 録画の実体のID
 * @param positionSec 録画の頭からの秒
 * @returns 番組のID・位置・物差し。録画が消えていれば`null`
 */
async function getBasis(
  db: Database,
  mediaId: number,
  positionSec: number,
): Promise<{ programId: number; positionSec: number; basis: WatchBasis } | null> {
  const [row] = await db
    .select({
      programId: programs.id,
      startAt: programs.startAt,
      programDurationMs: programs.durationMs,
      kind: programMedia.kind,
      status: programMedia.status,
      recordedFrom: programMedia.recordedFrom,
      durationMs: programMedia.durationMs,
    })
    .from(programMedia)
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .where(and(eq(programMedia.id, mediaId), isNull(programMedia.deletedAt)));
  if (row === undefined) return null;

  const timeline = await loadProgramTimeline(db, row.programId);
  const partIndex =
    timeline?.parts.findIndex(
      (p) => p.broadcast?.mediaId === mediaId || p.converted?.mediaId === mediaId,
    ) ?? -1;
  if (timeline !== null && partIndex >= 0) {
    return {
      programId: row.programId,
      positionSec: toLineSec(timeline, partIndex, positionSec),
      basis: {
        offsetMs: timeline.offsetMs,
        totalSec: timeline.totalSec,
        recording: timeline.recording,
      },
    };
  }
  const recording = row.kind === 'broadcast' && isRecordingBroadcast(row.status);
  return {
    programId: row.programId,
    positionSec,
    basis: {
      offsetMs: recordOffsetMs(row.recordedFrom, row.startAt),
      totalSec: recording ? 0 : (row.durationMs ?? row.programDurationMs) / 1000,
      recording,
    },
  };
}

/** 1回の位置の報せで「見た長さ」に足す上限（ミリ秒）。送る間隔（10秒）より十分長く、大きなシークを見た長さに数えない */
const WATCHED_STEP_MAX_MS = 30_000;

/** 再生の記録（watch_events）。同じ再生（playId）の報せは同じ行を更新する */
export interface PlayReport {
  /** 再生ごとにクライアントが付けるID */
  playId: string;
  /** 再生を開いた入口 */
  entry: WatchEntry;
}

/** 保存の結果。`finished`は見終わった扱い、`not_found`は録画が消えている */
export type SaveWatchResult = 'saved' | 'finished' | 'not_found';

/**
 * 再生画面が報せた位置（`mediaId`の録画の頭からの秒）を、番組のタイムラインの秒にして保存する。終わり近くなら見終わった扱いにして位置を消す。
 * 同じ利用者・番組の行は1つで、あとから保存した位置が前の位置を置き換える（分かれた録画のどちらで見たかは問わない）。
 * `play`があれば、再生の記録（watch_events）にも追記する（続きの位置の動きは変えない）
 *
 * @param db DB
 * @param userId ユーザーのID
 * @param mediaId 録画の実体のID
 * @param positionSec 録画の頭からの秒
 * @param play 再生の記録。なければ追記しない
 * @returns 保存の結果
 */
export async function saveWatchPosition(
  db: Database,
  userId: number,
  mediaId: number,
  positionSec: number,
  play?: PlayReport,
): Promise<SaveWatchResult> {
  const target = await getBasis(db, mediaId, positionSec);
  if (target === null) return 'not_found';
  const decision = decideWatchSave(target.positionSec, target.basis);
  const values = decision.finished
    ? { positionMs: 0, finished: true }
    : { positionMs: decision.positionMs, finished: false };
  await db
    .insert(watchStates)
    .values({ userId, programId: target.programId, ...values })
    .onConflictDoUpdate({
      target: [watchStates.userId, watchStates.programId],
      // $onUpdateは競合時の更新に効かないので、更新の時刻は自分で入れる
      set: { ...values, updatedAt: new Date() },
    });
  if (play !== undefined) {
    const lastPositionMs = Math.round(target.positionSec * 1000);
    const ending = decision.finished ? 'completed' : 'partial';
    await db
      .insert(watchEvents)
      .values({
        userId,
        programId: target.programId,
        playId: play.playId,
        entry: play.entry,
        ending,
        lastPositionMs,
        // おすすめから開いた再生は、もとの見せた記録を結ぶ：その番組の、なければ同じシリーズの番組の、最も新しい記録
        ...(play.entry === 'recommend'
          ? {
              recommendationLogId: sql<number | null>`(select rl.id from recommendation_logs rl
                join programs lp on lp.id = rl.program_id
                where rl.user_id = ${userId} and (rl.program_id = ${target.programId}
                  or lp.series_id = (select series_id from programs where id = ${target.programId}))
                order by (rl.program_id = ${target.programId}) desc, rl.day desc, rl.id desc limit 1)`,
            }
          : {}),
      })
      .onConflictDoUpdate({
        target: [watchEvents.userId, watchEvents.playId],
        set: {
          // 最後まで見たあとに戻って見ても、終わり方は最後までのまま
          ending: sql`case when ${watchEvents.ending} = 'completed' then 'completed' else ${ending} end`,
          watchedMs: sql`${watchEvents.watchedMs} + least(greatest(${lastPositionMs} - ${watchEvents.lastPositionMs}, 0), ${WATCHED_STEP_MAX_MS})`,
          lastPositionMs,
          updatedAt: new Date(),
        },
      });
  }
  return decision.finished ? 'finished' : 'saved';
}

/**
 * 「視聴済みにする」「未視聴に戻す」。どちらも続きの位置は0にする。
 * 何度呼んでも同じ結果になる。番組がなければ'not_found'
 *
 * @param db DB
 * @param userId ユーザーのID
 * @param programId 番組のID
 * @param watched 視聴済みにするなら`true`、未視聴に戻すなら`false`
 * @returns 結果
 */
export async function setWatched(
  db: Database,
  userId: number,
  programId: number,
  watched: boolean,
): Promise<'ok' | 'not_found'> {
  const [program] = await db
    .select({ id: programs.id })
    .from(programs)
    .where(eq(programs.id, programId));
  if (program === undefined) return 'not_found';
  const values = { positionMs: 0, finished: watched };
  await db
    .insert(watchStates)
    .values({ userId, programId, ...values })
    .onConflictDoUpdate({
      target: [watchStates.userId, watchStates.programId],
      set: { ...values, updatedAt: new Date() },
    });
  // 「視聴済みにする」は、再生とは別の1行の記録（これのみでは好みに数えない。再生の扱いは読み込み側で決める。docs/design/recommendations.md §3.1）
  if (watched) {
    await db
      .insert(watchEvents)
      .values({ userId, programId, entry: 'other', ending: 'marked_watched' });
  }
  return 'ok';
}

/**
 * 1つの番組の保存してある値
 *
 * @param db DB
 * @param userId ユーザーのID
 * @param programId 番組のID
 * @returns 保存してある値。なければ`null`
 */
export async function getWatchState(
  db: Database,
  userId: number,
  programId: number,
): Promise<StoredWatch | null> {
  const [row] = await db
    .select({ positionMs: watchStates.positionMs, finished: watchStates.finished })
    .from(watchStates)
    .where(and(eq(watchStates.userId, userId), eq(watchStates.programId, programId)));
  return row ?? null;
}

/**
 * 録画一覧の「続きから」の表示に使う、番組のID → 見た割合。出さない番組は含めない
 *
 * @param db DB
 * @param userId ユーザーのID
 * @param list 調べる番組（IDと長さ）
 * @returns 番組のIDごとの見た割合
 */
export async function getWatchProgressMap(
  db: Database,
  userId: number,
  list: { id: number; durationMs: number }[],
): Promise<Map<number, WatchProgress>> {
  const result = new Map<number, WatchProgress>();
  if (list.length === 0) return result;
  const rows = await db
    .select({
      programId: watchStates.programId,
      positionMs: watchStates.positionMs,
      finished: watchStates.finished,
    })
    .from(watchStates)
    .where(
      and(
        eq(watchStates.userId, userId),
        inArray(
          watchStates.programId,
          list.map((program) => program.id),
        ),
      ),
    );
  const durations = new Map(list.map((program) => [program.id, program.durationMs]));
  for (const row of rows) {
    const progress = progressOf(row, durations.get(row.programId) ?? 0);
    if (progress !== null) result.set(row.programId, progress);
  }
  return result;
}

/**
 * 番組表・検索の詳細に出す、1つの番組の「続きから」の状態
 *
 * @param db DB
 * @param userId ユーザーのID
 * @param program 番組（ID・開始・終了）
 * @returns 見た割合。見ていない番組は`null`
 */
export async function getProgramWatch(
  db: Database,
  userId: number,
  program: { id: number; startAt: Date; endAt: Date },
): Promise<WatchProgress | null> {
  const stored = await getWatchState(db, userId, program.id);
  return progressOf(stored, program.endAt.getTime() - program.startAt.getTime());
}
