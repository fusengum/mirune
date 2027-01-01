/**
 * おすすめの言葉の文書頻度。
 *
 * 番組表の全番組を同じ番組のまとめごとに1文書として数え、プロセスの中に24時間とっておく（DBに表は作らない。字幕は読まない）。
 * coordinatorの定期の処理と、webがおすすめを作り直すときが使う。
 *
 * @see docs/design/recommendations.md §14.4
 * @module
 */
import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import {
  type WordIndex,
  buildWordIndex,
  groupShows,
  normalizeSeriesName,
  programWords,
  showKeyOf,
} from '../domain';
import type { Database } from './client';
import { programs, series } from './schema';

/** 文書頻度をとっておく時間（ミリ秒）。24時間 */
export const WORD_INDEX_TTL_MS = 24 * 3_600_000;
/** 番組表を読む1回の行数 */
const PAGE = 5_000;

let cached: { index: WordIndex; builtAt: number } | null = null;
let building: Promise<WordIndex> | null = null;

/**
 * 番組表の全番組から文書頻度を作る。ほかの番組と共有している行（`sharedWithProgramId`あり）は除く。
 *
 * @param db 問い合わせ先のDB
 * @returns 文書頻度
 */
export async function buildWordIndexFromDb(db: Database): Promise<WordIndex> {
  const rows: {
    id: number;
    channelId: number;
    seriesId: number | null;
    name: string;
    normName: string;
    words: string[];
  }[] = [];
  for (let after = 0; ;) {
    const page = await db
      .select({
        id: programs.id,
        channelId: programs.channelId,
        seriesId: programs.seriesId,
        name: programs.name,
        description: programs.description,
        extended: programs.extended,
        normName: series.normName,
      })
      .from(programs)
      .leftJoin(series, eq(series.id, programs.seriesId))
      .where(and(gt(programs.id, after), isNull(programs.sharedWithProgramId)))
      .orderBy(asc(programs.id))
      .limit(PAGE);
    for (const r of page) {
      rows.push({
        id: r.id,
        channelId: r.channelId,
        seriesId: r.seriesId,
        name: r.name,
        normName: r.normName ?? normalizeSeriesName(r.name),
        words: [...programWords(r).keys()],
      });
    }
    const last = page[page.length - 1];
    if (last === undefined || page.length < PAGE) break;
    after = last.id;
  }
  const groups = groupShows(
    rows.map((r) => ({
      id: r.id,
      channelId: r.channelId,
      seriesId: r.seriesId,
      showKey: showKeyOf(r.channelId, r.normName),
      name: r.name,
    })),
  );
  return buildWordIndex(rows.map((r) => ({ ...r, groupKey: groups.get(r.id) ?? `g:${r.id}` })));
}

/**
 * 文書頻度を返す。24時間たつまでは、とっておいたものを使う。
 *
 * @param db 問い合わせ先のDB
 * @param now 今の時刻。省略時は現在
 * @returns 文書頻度
 */
export async function loadWordIndex(db: Database, now: Date = new Date()): Promise<WordIndex> {
  if (cached !== null && now.getTime() - cached.builtAt < WORD_INDEX_TTL_MS) return cached.index;
  building ??= buildWordIndexFromDb(db)
    .then((index) => {
      cached = { index, builtAt: now.getTime() };
      return index;
    })
    .finally(() => {
      building = null;
    });
  return building;
}

/** とっておいた文書頻度を捨てる（試験用） */
export function resetWordIndexCache(): void {
  cached = null;
}
