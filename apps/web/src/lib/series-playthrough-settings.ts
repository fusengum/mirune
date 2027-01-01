/**
 * シリーズの連続再生の、ユーザーごとの設定の読み書き。`users`の列に持つ。
 *
 * 行がなければ既定（自動で再生する：オン、視聴済みの回をとばす：オフ）。
 *
 * @see docs/design/series-playthrough.md §9
 * @module
 */
import { eq } from 'drizzle-orm';
import { type Database, users } from '@mirune/shared/db';

/** シリーズの連続再生の設定 */
export interface SeriesPlaythroughSettings {
  /** 次の回を自動で再生する */
  autoNext: boolean;
  /** 視聴済みの回をとばす */
  skipWatched: boolean;
}

/**
 * ユーザーのシリーズの連続再生の設定を読む。
 *
 * @param db - DBの接続
 * @param userId - ユーザーの番号
 * @returns 設定。行がなければ既定
 */
export async function getSeriesPlaythroughSettings(
  db: Database,
  userId: number,
): Promise<SeriesPlaythroughSettings> {
  const [row] = await db
    .select({ autoNext: users.autoNextEpisode, skipWatched: users.skipWatchedEpisodes })
    .from(users)
    .where(eq(users.id, userId));
  return { autoNext: row?.autoNext ?? true, skipWatched: row?.skipWatched ?? false };
}

/**
 * 渡した項目だけ書き換える（空なら何もしない）。
 *
 * @param db - DBの接続
 * @param userId - ユーザーの番号
 * @param patch - 書き換える項目
 * @returns 書いたあとの設定
 */
export async function setSeriesPlaythroughSettings(
  db: Database,
  userId: number,
  patch: { autoNext?: boolean | undefined; skipWatched?: boolean | undefined },
): Promise<SeriesPlaythroughSettings> {
  const set = {
    ...(patch.autoNext === undefined ? {} : { autoNextEpisode: patch.autoNext }),
    ...(patch.skipWatched === undefined ? {} : { skipWatchedEpisodes: patch.skipWatched }),
  };
  if (Object.keys(set).length > 0) await db.update(users).set(set).where(eq(users.id, userId));
  return getSeriesPlaythroughSettings(db, userId);
}
