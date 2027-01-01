/**
 * シリーズと「毎回残す」の読み書き。
 *
 * 「毎回残す」はユーザーごと（`series_rules`）。付けたシリーズの新しい回は、変換が完了したときにworkerが残す。
 * 番組のシリーズは、まだ判定していなければここで判定して書く。再生画面の「同じシリーズ」と連続再生の次の回の
 * 読み出しも持つ（並びと「とばす」の決まりは`series-next.ts`・`series-episodes.ts`）。
 *
 * @see docs/design/series-playthrough.md §5
 * @module
 */
import { and, asc, desc, eq, gt, or, sql } from 'drizzle-orm';
import {
  type Database,
  channels,
  clearAlwaysKeep,
  ensureProgramSeries,
  programs,
  series,
  seriesRules,
  setAlwaysKeep,
  users,
  watchStates,
} from '@mirune/shared/db';
import {
  type SeriesBasisKind,
  describeSeries,
  describeSeriesBasis,
  describeSlot,
} from '@mirune/shared/domain';
import { loadProgramItems, playableProgram } from './programs';
import {
  SERIES_EPISODE_LIMIT,
  type SeriesEpisode,
  episodeTarget,
  episodeTitle,
} from './series-episodes';
import {
  type NextCandidate,
  pickNextEpisode,
  pickResumeEpisode,
  skippedEpisodesText,
} from './series-next';

/** 番組の詳細と再生画面のカードに出す、シリーズの欄 */
export interface ProgramSeriesCard {
  seriesId: number;
  /** シリーズの名前 */
  name: string;
  basis: Exclude<SeriesBasisKind, 'none'>;
  /** 判定の根拠を利用者の言葉で（`番組名と放送時刻から判定`） */
  basisText: string;
  /** 番組名で判定したシリーズの放送の時間帯（`木曜 21:00 ごろ`）。放送の番組情報のシリーズはnull */
  slotText: string | null;
  /** このシリーズの再生できる番組の数（同じシリーズの番組を見るリンクを出すか決める） */
  playableCount: number;
  /** 自分が「毎回残す」を付けている */
  alwaysKeep: boolean;
}

/**
 * 番組のシリーズの欄。シリーズを持たない番組（番組名がない）はnull。
 * まだ判定していない番組は、ここで判定して書く（毎回残すを付けられるように）。
 *
 * @param db - DBの接続
 * @param programId - 番組の番号
 * @param userId - 「毎回残す」を付けているかを調べるユーザー
 * @returns シリーズの欄
 */
export async function getProgramSeriesCard(
  db: Database,
  programId: number,
  userId: number,
): Promise<ProgramSeriesCard | null> {
  const found = await ensureProgramSeries(db, programId);
  if (found === null) return null;

  const [[count], [rule]] = await Promise.all([
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(programs)
      .where(and(eq(programs.seriesId, found.id), playableProgram)),
    db
      .select({ alwaysKeep: seriesRules.alwaysKeep })
      .from(seriesRules)
      .where(and(eq(seriesRules.seriesId, found.id), eq(seriesRules.userId, userId))),
  ]);
  return {
    seriesId: found.id,
    name: found.name,
    basis: found.basis,
    basisText: describeSeriesBasis(found.basis) ?? '',
    slotText:
      found.basis === 'title_slot' && found.weekdays !== null && found.slotMinute !== null
        ? describeSlot({ weekdays: found.weekdays, minute: found.slotMinute })
        : null,
    playableCount: count?.n ?? 0,
    alwaysKeep: rule?.alwaysKeep === true,
  };
}

/** 「毎回残す」の操作の結果 */
export type AlwaysKeepResult =
  | { status: 'on'; seriesId: number; name: string }
  | { status: 'off'; seriesId: number }
  | { status: 'not_found' }
  | { status: 'no_series' };

/**
 * 番組のシリーズに「毎回残す」を付ける（すでに付いていれば何もしない）。
 *
 * @param db - DBの接続
 * @param programId - 番組の番号
 * @param userId - ユーザーの番号
 * @returns 結果。番組がなければ`not_found`、シリーズがなければ`no_series`
 */
export async function enableAlwaysKeep(
  db: Database,
  programId: number,
  userId: number,
): Promise<AlwaysKeepResult> {
  const [program] = await db
    .select({ id: programs.id })
    .from(programs)
    .where(eq(programs.id, programId));
  if (program === undefined) return { status: 'not_found' };
  const found = await ensureProgramSeries(db, programId);
  if (found === null) return { status: 'no_series' };
  await setAlwaysKeep(db, { seriesId: found.id, userId });
  return { status: 'on', seriesId: found.id, name: found.name };
}

/**
 * 番組のシリーズの「毎回残す」を外す（付いていなくても成功）。残した番組は、そのまま残る。
 *
 * @param db - DBの接続
 * @param programId - 番組の番号
 * @param userId - ユーザーの番号
 * @returns 結果。番組がなければ`not_found`
 */
export async function disableAlwaysKeepOfProgram(
  db: Database,
  programId: number,
  userId: number,
): Promise<AlwaysKeepResult> {
  const [program] = await db
    .select({ seriesId: programs.seriesId })
    .from(programs)
    .where(eq(programs.id, programId));
  if (program === undefined) return { status: 'not_found' };
  if (program.seriesId === null) return { status: 'off', seriesId: 0 };
  await clearAlwaysKeep(db, { seriesId: program.seriesId, userId });
  return { status: 'off', seriesId: program.seriesId };
}

/**
 * シリーズの番号から「毎回残す」を外す（一覧の解除）。付いていなくても成功。
 *
 * @param db - DBの接続
 * @param seriesId - シリーズの番号
 * @param userId - ユーザーの番号
 */
export async function disableAlwaysKeepOfSeries(
  db: Database,
  seriesId: number,
  userId: number,
): Promise<void> {
  await clearAlwaysKeep(db, { seriesId, userId });
}

/** 付けているシリーズの一覧の1行 */
export interface AlwaysKeepEntry {
  seriesId: number;
  name: string;
  channelId: number;
  channelName: string;
  /** 判定の根拠を利用者の言葉で */
  basisText: string;
  /** 放送の時間帯。放送の番組情報のシリーズはnull */
  slotText: string | null;
  /** 再生できる番組の数 */
  playableCount: number;
  /** そのうち、残している番組の数 */
  keptCount: number;
  /** 付けた日時 */
  since: Date;
}

/**
 * 自分が「毎回残す」を付けているシリーズを読む。付けたのが新しい順。
 *
 * @param db - DBの接続
 * @param userId - ユーザーの番号
 * @returns シリーズの一覧
 */
export async function listAlwaysKeepSeries(
  db: Database,
  userId: number,
): Promise<AlwaysKeepEntry[]> {
  const rows = await db
    .select({
      seriesId: series.id,
      name: series.name,
      channelId: series.channelId,
      channelName: channels.name,
      basis: series.basis,
      weekdays: sql<number | null>`coalesce(${series.weekdays}, 1 << ${series.weekday})`,
      slotMinute: series.slotMinute,
      since: seriesRules.createdAt,
      playableCount: sql<number>`(
        select count(*)::int from programs where programs.series_id = ${series.id} and ${playableProgram}
      )`,
      keptCount: sql<number>`(
        select count(*)::int from programs join keeps on keeps.program_id = programs.id
        where programs.series_id = ${series.id}
      )`,
    })
    .from(seriesRules)
    .innerJoin(series, eq(series.id, seriesRules.seriesId))
    .innerJoin(channels, eq(channels.id, series.channelId))
    .where(and(eq(seriesRules.userId, userId), eq(seriesRules.alwaysKeep, true)))
    .orderBy(desc(seriesRules.createdAt), asc(series.id));
  return rows.map((row) => ({
    seriesId: row.seriesId,
    name: row.name,
    channelId: row.channelId,
    channelName: row.channelName,
    basisText: describeSeriesBasis(row.basis) ?? '',
    slotText:
      row.basis === 'title_slot' && row.weekdays !== null && row.slotMinute !== null
        ? describeSlot({ weekdays: row.weekdays, minute: row.slotMinute })
        : null,
    playableCount: row.playableCount,
    keptCount: row.keptCount,
    since: row.since,
  }));
}

/**
 * 同じシリーズで再生できる回を、新しい順に最大SERIES_EPISODE_LIMIT本（開いている番組は除く）。
 * 再生画面の「同じシリーズ」のカードに出す。見ている途中の状態は自分の分（`userId`）。
 *
 * @param db - DBの接続
 * @param input - 読む条件。`excludeProgramId`は開いている番組
 * @returns 回の一覧
 */
export async function listSeriesEpisodes(
  db: Database,
  input: { seriesId: number; excludeProgramId: number; userId: number },
): Promise<SeriesEpisode[]> {
  const rows = await db
    .select({ id: programs.id, name: programs.name, eitSeries: programs.eitSeries })
    .from(programs)
    .where(
      and(
        eq(programs.seriesId, input.seriesId),
        sql`${programs.id} <> ${input.excludeProgramId}`,
        playableProgram,
      ),
    )
    .orderBy(desc(programs.startAt), desc(programs.id))
    .limit(SERIES_EPISODE_LIMIT);
  const items = await loadProgramItems(
    db,
    rows.map((row) => row.id),
    input.userId,
  );
  const byId = new Map(rows.map((row) => [row.id, row]));
  return items.flatMap((item) => {
    const target = episodeTarget(item);
    const row = byId.get(item.id);
    if (target === null || row === undefined) return [];
    return [
      {
        programId: item.id,
        mediaId: target.mediaId,
        hasThumbnail: target.hasThumbnail,
        title: episodeTitle(item.name, row.eitSeries),
        startAt: item.startAt,
        watch: item.watch,
      },
    ];
  });
}

/** 連続再生の次の回（再生画面の見終わったときの予告。docs/design/series-playthrough.md §5、§9） */
export interface NextEpisode {
  programId: number;
  /** 開く再生画面の番号（変換済みがあればそれ、なければDR） */
  mediaId: number;
  /** 回の名前（`第 4 話`。放送に話数がなければ番組名） */
  title: string;
  /** 放送の開始時刻 */
  startAt: Date;
  /** サムネイルの絵がある（変換済みの実体のみ持つ） */
  hasThumbnail: boolean;
  /** 話数がとんだときの案内（`第6話は録画がありません。`）。なければnull */
  skippedText: string | null;
}

/** 候補を読む本数の上限。視聴済みをとばす設定で、これより長く見終わった回が続くことは想定しない */
const NEXT_CANDIDATE_LIMIT = 200;

/**
 * 見終わった番組の次の回と、連続再生の設定。番組がなければnull。
 * 候補はSQLで、同じシリーズの再生できる番組のうち、いまの回より放送が後のもの（録画中の番組を除く）。
 *
 * @param db - DBの接続
 * @param input - 見終わった番組と、見るユーザー
 * @returns 次の回と、次の回を自動で再生するか
 */
export async function getNextEpisode(
  db: Database,
  input: { programId: number; userId: number },
): Promise<{ next: NextEpisode | null; autoNext: boolean } | null> {
  const [[current], [setting]] = await Promise.all([
    db
      .select({
        id: programs.id,
        seriesId: programs.seriesId,
        startAt: programs.startAt,
        eitSeries: programs.eitSeries,
      })
      .from(programs)
      .where(eq(programs.id, input.programId)),
    db
      .select({ autoNext: users.autoNextEpisode, skipWatched: users.skipWatchedEpisodes })
      .from(users)
      .where(eq(users.id, input.userId)),
  ]);
  if (current === undefined) return null;
  const autoNext = setting?.autoNext ?? true;
  if (current.seriesId === null) return { next: null, autoNext };

  const rows = await db
    .select({
      id: programs.id,
      name: programs.name,
      startAt: programs.startAt,
      eitSeries: programs.eitSeries,
      finished: watchStates.finished,
    })
    .from(programs)
    .leftJoin(
      watchStates,
      and(eq(watchStates.programId, programs.id), eq(watchStates.userId, input.userId)),
    )
    .where(
      and(
        eq(programs.seriesId, current.seriesId),
        or(
          gt(programs.startAt, current.startAt),
          and(eq(programs.startAt, current.startAt), gt(programs.id, current.id)),
        ),
        playableProgram,
        // 録画中の番組は終わりに着かないので、続けて見る相手にしない
        sql`not exists (select 1 from program_media m where m.program_id = ${programs.id}
          and m.kind = 'broadcast' and m.status in ('recording', 'recording_file') and m.deleted_at is null)`,
      ),
    )
    .orderBy(asc(programs.startAt), asc(programs.id))
    .limit(NEXT_CANDIDATE_LIMIT);

  const byId = new Map(rows.map((row) => [row.id, row]));
  const candidates: NextCandidate[] = rows.map((row) => ({
    programId: row.id,
    startAt: row.startAt,
    finished: row.finished === true,
    episode: describeSeries(row.eitSeries)?.episode ?? null,
  }));
  const picked = pickNextEpisode(
    { programId: current.id, startAt: current.startAt },
    candidates,
    setting?.skipWatched ?? false,
  );
  const row = picked === null ? undefined : byId.get(picked.programId);
  if (picked === null || row === undefined) return { next: null, autoNext };

  const [item] = await loadProgramItems(db, [picked.programId], input.userId);
  const target = item === undefined ? null : episodeTarget(item);
  if (target === null) return { next: null, autoNext };
  return {
    autoNext,
    next: {
      programId: picked.programId,
      mediaId: target.mediaId,
      title: episodeTitle(row.name, row.eitSeries),
      startAt: row.startAt,
      hasThumbnail: target.hasThumbnail,
      skippedText: skippedEpisodesText(
        describeSeries(current.eitSeries)?.episode ?? null,
        picked.episode,
      ),
    },
  };
}

/**
 * 「毎回残すシリーズ」の「続きから見る」で開く回（docs/design/series-playthrough.md §5.3）。
 * シリーズの再生できる番組（録画中を除く）のうち、見終わっていない最も古い回。再生できる回がなければnull。
 *
 * @param db - DBの接続
 * @param input - シリーズと、見るユーザー
 * @returns 開く番組と実体の番号
 */
export async function getResumeEpisode(
  db: Database,
  input: { seriesId: number; userId: number },
): Promise<{ programId: number; mediaId: number } | null> {
  const rows = await db
    .select({ id: programs.id, startAt: programs.startAt, finished: watchStates.finished })
    .from(programs)
    .leftJoin(
      watchStates,
      and(eq(watchStates.programId, programs.id), eq(watchStates.userId, input.userId)),
    )
    .where(
      and(
        eq(programs.seriesId, input.seriesId),
        playableProgram,
        // 録画中の番組は終わりに着かないので、続けて見る相手にしない
        sql`not exists (select 1 from program_media m where m.program_id = ${programs.id}
          and m.kind = 'broadcast' and m.status in ('recording', 'recording_file') and m.deleted_at is null)`,
      ),
    );
  const picked = pickResumeEpisode(
    rows.map((row) => ({
      programId: row.id,
      startAt: row.startAt,
      finished: row.finished === true,
      episode: null,
    })),
  );
  if (picked === null) return null;
  const [item] = await loadProgramItems(db, [picked.programId], input.userId);
  const target = item === undefined ? null : episodeTarget(item);
  return target === null ? null : { programId: picked.programId, mediaId: target.mediaId };
}
