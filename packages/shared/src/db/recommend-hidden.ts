/**
 * 「おすすめに出さない」の書き込みと読み出し。
 *
 * シリーズごと（シリーズのない番組はその番組のみ）に、利用者ごとに外す。同じ局・同じ正規化名のシリーズ
 * （showKey。時刻の違いで別のシリーズになったもの）もまとめて外す。外すのはおすすめの候補（と探索）からのみで、
 * 好みの点は変えない（見た割合の分母には、録画のあった単位として元から数えている）。
 *
 * @see docs/design/recommendations.md §9.2
 * @module
 */
import { and, eq } from 'drizzle-orm';
import { type RecCandidate, normalizeSeriesName, showKeyOf } from '../domain';
import type { Database } from './client';
import { channels, programs, recommendationHidden, series } from './schema';

/** 「おすすめに出さない」にした1件 */
export interface HiddenRecommendation {
  /** recommendation_hiddenのid */
  id: number;
  /** 外した単位のキー（`series:<シリーズのid>`、シリーズのない番組は`program:<番組のid>`） */
  unitKey: string;
  /** 同じ局・同じ名前のシリーズをまとめて外すためのキー。作れないときはnull */
  showKey: string | null;
  /** 一覧に出す名前（シリーズの名前、なければ番組の名前） */
  name: string;
  /** 外したときの局の名前 */
  channelName: string;
}

/**
 * 「おすすめに出さない」にした一覧を、外した順に返す。
 *
 * @param db 問い合わせ先のDB
 * @param userId ユーザーのid
 * @returns 外した件
 */
export async function listHiddenRecommendations(
  db: Database,
  userId: number,
): Promise<HiddenRecommendation[]> {
  const rows = await db
    .select({
      id: recommendationHidden.id,
      unitKey: recommendationHidden.unitKey,
      showKey: recommendationHidden.showKey,
      name: recommendationHidden.name,
      channelName: recommendationHidden.channelName,
    })
    .from(recommendationHidden)
    .where(eq(recommendationHidden.userId, userId))
    .orderBy(recommendationHidden.createdAt, recommendationHidden.id);
  return rows;
}

/**
 * 外す番組のキーを集める。外した単位と、同じ局・同じ名前（showKey）の候補の単位、それらの候補が入る同じ番組のまとめ。
 * `recommend`のexcludeKeysに渡す。
 *
 * @param hidden 外した件
 * @param candidates おすすめの候補
 * @returns 外す単位と、同じ番組のまとめのキー
 */
export function hiddenKeys(
  hidden: readonly Pick<HiddenRecommendation, 'unitKey' | 'showKey'>[],
  candidates: readonly Pick<RecCandidate, 'unitKey' | 'groupKey' | 'channelId' | 'normName'>[],
): Set<string> {
  const shows = new Set(hidden.flatMap((h) => (h.showKey === null ? [] : [h.showKey])));
  const keys = new Set(hidden.map((h) => h.unitKey));
  for (const c of candidates) {
    const show = showKeyOf(c.channelId, c.normName);
    if (keys.has(c.unitKey) || (show !== null && shows.has(show))) {
      keys.add(c.unitKey);
      keys.add(c.groupKey);
    }
  }
  return keys;
}

/**
 * 番組のシリーズ（なければその番組）をおすすめに出さない。すでに外していれば（同じ名前のシリーズも含め）何も足さない。
 *
 * @param db 書き込み先のDB
 * @param userId ユーザーのid
 * @param programId 外す番組のid
 * @returns 一覧に出す行。番組がなければnull
 */
export async function hideRecommendation(
  db: Database,
  userId: number,
  programId: number,
): Promise<HiddenRecommendation | null> {
  const [row] = await db
    .select({
      id: programs.id,
      name: programs.name,
      seriesId: programs.seriesId,
      seriesName: series.name,
      normName: series.normName,
      channelId: programs.channelId,
      channelName: channels.name,
    })
    .from(programs)
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .leftJoin(series, eq(series.id, programs.seriesId))
    .where(eq(programs.id, programId));
  if (row === undefined) return null;
  const unitKey = row.seriesId === null ? `program:${row.id}` : `series:${row.seriesId}`;
  const showKey = showKeyOf(row.channelId, row.normName ?? normalizeSeriesName(row.name));
  const existing = await listHiddenRecommendations(db, userId);
  const same = existing.find(
    (h) => h.unitKey === unitKey || (showKey !== null && h.showKey === showKey),
  );
  if (same !== undefined) return same;
  const value = {
    userId,
    unitKey,
    showKey,
    name: row.seriesName ?? row.name,
    channelName: row.channelName,
  };
  const [inserted] = await db
    .insert(recommendationHidden)
    .values(value)
    .onConflictDoNothing()
    .returning({ id: recommendationHidden.id });
  return {
    id: inserted?.id ?? 0,
    unitKey,
    showKey,
    name: value.name,
    channelName: value.channelName,
  };
}

/**
 * おすすめに戻す。なければ何もしない（何度呼んでも同じ）。
 *
 * @param db 書き込み先のDB
 * @param userId ユーザーのid（ほかのユーザーの行は消さない）
 * @param id 戻す行のid
 */
export async function unhideRecommendation(
  db: Database,
  userId: number,
  id: number,
): Promise<void> {
  await db
    .delete(recommendationHidden)
    .where(and(eq(recommendationHidden.id, id), eq(recommendationHidden.userId, userId)));
}
