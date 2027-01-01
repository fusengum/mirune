/**
 * イマーシブの番組の詳細に出す内容を、サーバーでまとめて読む。DBとRedisを読む。
 *
 * @see docs/design/immersive-mode.md §3.6
 * @module
 */
import type { Database } from '@mirune/shared/db';
import { getProgramCmMark } from './cm-marks';
import type { ProgramCmMark } from './cm-marks';
import { getEnv } from './env';
import { getProgramBackupNote } from './export-status';
import {
  type GuideProgram,
  type StoredProgramInfo,
  getGuideProgram,
  getProgramInfo,
} from './guide';
import { type ProgramState, decideProgramState } from './guide-status';
import { resumeLineSecOf } from './player-line';
import { getProgramGapNote, loadProgramTimeline } from './program-timeline';
import { loadProgramItems } from './programs';
import type { ProgramListItem } from './programs';
import { type ProgramReservationView, getProgramReservationView } from './reservations';
import { type ProgramSeriesCard, getProgramSeriesCard, listSeriesEpisodes } from './series';
import type { SeriesEpisode } from './series-episodes';
import { cmDetectRunningOf } from './signals';
import type { WatchProgress } from './watch-resume';
import { getProgramWatch, getWatchState } from './watch-states';

/** 「同じシリーズ」に並べる回の数（PCは4列） */
export const DETAIL_SERIES_MAX = 4;

/**
 * イマーシブの番組の詳細（`/programs/<番組の番号>`）に要るもの。
 * 通常の表示の番組の詳細（番組表・検索・録画一覧のカード）と同じ読み出しを集める。新しい問い合わせは作らない
 */
export interface ProgramDetailData {
  /** 番組 */
  program: GuideProgram;
  /** 録画一覧の行の形（局名、ジャンル、絵の実体）。番組表に出る番組は必ずある */
  item: ProgramListItem;
  /** 番組の状態（録画の有無、再生できるか） */
  state: ProgramState;
  /** 保存してある番組の詳しい情報。なければnull */
  info: StoredProgramInfo | null;
  /** 同じシリーズの案内。シリーズでなければnull */
  seriesCard: ProgramSeriesCard | null;
  /** 視聴の記録。なければnull */
  watch: WatchProgress | null;
  /** CMスキップの状況。なければnull */
  cm: ProgramCmMark | null;
  /** 予約の状況。なければnull */
  reservation: ProgramReservationView | null;
  /** 録画がない区間の文。録画が分かれていなければnull */
  gapNote: string | null;
  /** 録画のバックアップの1行（バックアップ済み・待ち・失敗）。バックアップ先がない・対象でなければnull */
  backupNote: string | null;
  /** 続きから再生する位置（秒）。続きがなければnull */
  resumeSec: number | null;
  /** 同じシリーズで再生できる回（新しい順、この番組は除く） */
  episodes: SeriesEpisode[];
}

/**
 * 番組の詳細に要るものを読む
 *
 * @param db DB
 * @param userId 見ている利用者のID
 * @param programId 番組の番号
 * @param now いまの時刻
 * @returns 番組の詳細。番組がなければnull
 */
export async function loadProgramDetail(
  db: Database,
  userId: number,
  programId: number,
  now: Date,
): Promise<ProgramDetailData | null> {
  const program = await getGuideProgram(db, programId, userId);
  if (program === null) return null;
  const [items, info, seriesCard, watch, cm, reservation, gapNote, stored, line, backupNote] =
    await Promise.all([
      loadProgramItems(db, [programId], userId),
      getProgramInfo(db, programId),
      getProgramSeriesCard(db, programId, userId),
      getProgramWatch(db, userId, program),
      getProgramCmMark(db, programId, cmDetectRunningOf),
      getProgramReservationView(db, programId, now, getEnv().MIRUNE_ARCHIVE_ROOT),
      getProgramGapNote(db, program),
      getWatchState(db, userId, programId),
      loadProgramTimeline(db, programId),
      getProgramBackupNote(db, programId),
    ]);
  const item = items[0];
  if (item === undefined) return null;
  const episodes =
    seriesCard === null || seriesCard.playableCount < 2
      ? []
      : (
          await listSeriesEpisodes(db, {
            seriesId: seriesCard.seriesId,
            excludeProgramId: programId,
            userId,
          })
        ).slice(0, DETAIL_SERIES_MAX);
  return {
    program,
    item,
    state: decideProgramState({ media: program.media, startAt: program.startAt, now }),
    info,
    seriesCard,
    watch,
    cm,
    reservation,
    gapNote,
    backupNote,
    resumeSec: line === null ? null : resumeLineSecOf(line, stored),
    episodes,
  };
}
