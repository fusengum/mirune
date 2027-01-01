/**
 * イマーシブのホームの、通常のホームにない2つの行のデータを読む。
 *
 * 「新しく録画された番組」の行のために、再生できる新しい番組を読む。
 * ジャンル別の行は、再生できる新しい番組を`GENRE_POOL`本（8局の全録で約1週間分）までジャンル（大分類）ごとに数え、
 * 多いジャンルから選んで、ジャンルごとに新しい番組を並べる（新しい60本だけから選ぶと、局が多いと半日ほどで埋まり、
 * 深夜のアニメのように時間帯の偏るジャンルが出なくなるため）。
 * 「毎回残す」のシリーズは、既存の一覧（`listAlwaysKeepSeries`）に、開く先の最新の回を足す。
 * programsを読むのみで、書き込みはしない。
 *
 * @see docs/design/immersive-mode.md §15
 * @module
 */
import { and, desc, inArray } from 'drizzle-orm';
import { type Database, programs } from '@mirune/shared/db';
import { getHomeGenres } from './home-genres';
import { type GenreGroup, pickGenreGroups } from './immersive-home';
import { type ProgramListItem, loadProgramItems, playableProgram } from './programs';
import { listAlwaysKeepSeries } from './series';

/** 「新しく録画された番組」の行のために読む、再生できる新しい番組の数 */
export const RECENT_POOL = 60;
/** ジャンル別の行のために数える、再生できる新しい番組の数（期間で切らないのは、録画が止まっていた週も行を出すため） */
export const GENRE_POOL = 1000;
/** 「毎回残す」のシリーズの行に並べる数の上限 */
const SERIES_MAX = 12;

/**
 * 再生できる番組を新しい順に`RECENT_POOL`本読む
 *
 * @param db DB接続
 * @param userId 続きの位置を読むユーザー
 * @returns 番組の行の形の一覧。続きの位置は`userId`の分
 */
export async function loadRecentPool(db: Database, userId: number): Promise<ProgramListItem[]> {
  const rows = await db
    .select({ id: programs.id })
    .from(programs)
    .where(playableProgram)
    .orderBy(desc(programs.startAt), desc(programs.id))
    .limit(RECENT_POOL);
  return loadProgramItems(
    db,
    rows.map((row) => row.id),
    userId,
  );
}

/**
 * 「毎回残す」を付けたシリーズと、それぞれの再生できる最新の回を読む。再生できる回がないシリーズは出さない
 *
 * @param db DB接続
 * @param userId 「毎回残す」を付けたユーザー
 * @returns シリーズの名前と回数と、開く先の最新の回。並べるのは`SERIES_MAX`本まで
 */
export async function loadAlwaysKeepRow(
  db: Database,
  userId: number,
): Promise<{ name: string; playableCount: number; keptCount: number; item: ProgramListItem }[]> {
  const entries = (await listAlwaysKeepSeries(db, userId)).slice(0, SERIES_MAX);
  if (entries.length === 0) return [];
  const rows = await db
    .select({ id: programs.id, seriesId: programs.seriesId })
    .from(programs)
    .where(
      and(
        inArray(
          programs.seriesId,
          entries.map((entry) => entry.seriesId),
        ),
        playableProgram,
      ),
    )
    .orderBy(desc(programs.startAt), desc(programs.id));
  const latest = new Map<number, number>();
  for (const row of rows) {
    if (row.seriesId !== null && !latest.has(row.seriesId)) latest.set(row.seriesId, row.id);
  }
  const items = new Map(
    (await loadProgramItems(db, [...latest.values()], userId)).map((item) => [item.id, item]),
  );
  return entries.flatMap((entry) => {
    const id = latest.get(entry.seriesId);
    const item = id === undefined ? undefined : items.get(id);
    return item === undefined
      ? []
      : [
          {
            name: entry.name,
            playableCount: entry.playableCount,
            keptCount: entry.keptCount,
            item,
          },
        ];
  });
}

/**
 * ジャンル別の行の番組を読む。再生できる新しい番組を`GENRE_POOL`本までジャンルごとに数えて選ぶ。
 * 利用者が個人設定で出すジャンルを選択していれば、その順に出す（`users.home_genres`）
 *
 * @param db DB接続
 * @param userId 続きの位置を読むユーザー
 * @returns ジャンル別の行（番組の多いジャンルから）
 */
export async function loadGenreGroups(db: Database, userId: number): Promise<GenreGroup[]> {
  const [rows, chosen] = await Promise.all([
    db
      .select({ id: programs.id, genres: programs.genres })
      .from(programs)
      .where(playableProgram)
      .orderBy(desc(programs.startAt), desc(programs.id))
      .limit(GENRE_POOL),
    getHomeGenres(db, userId),
  ]);
  const picked = pickGenreGroups(rows, chosen);
  const items = new Map(
    (
      await loadProgramItems(
        db,
        picked.flatMap((group) => group.ids),
        userId,
      )
    ).map((item) => [item.id, item]),
  );
  return picked.map((group) => ({
    genre: group.genre,
    items: group.ids.flatMap((id) => {
      const item = items.get(id);
      return item === undefined ? [] : [item];
    }),
  }));
}
