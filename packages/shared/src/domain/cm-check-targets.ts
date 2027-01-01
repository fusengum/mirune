/**
 * ロゴの確かめに使う録画の選び方。副作用なし。
 *
 * coordinator（自動で選ぶ）とweb（「ほかの録画で確かめる」の候補）が同じ順に並べる。
 *
 * @see docs/design/cm-detection.md §4.4
 * @see docs/design/cm-detection.md §4.19
 * @module
 */

/** 番組のジャンル（ARIBの大分類lv1・中分類lv2。programs.genres） */
export interface ProgramGenre {
  /** 大分類 */
  lv1: number;
  /** 中分類 */
  lv2?: number | undefined;
}

/** ショッピング・通販（大分類0x2「情報／ワイドショー」の中分類0x4）。局の透かしロゴを出さない番組が多い */
export const SHOPPING_GENRE = { lv1: 0x2, lv2: 0x4 } as const;

/**
 * programs.genres（jsonb）を読む。形の違う要素は捨てる。
 *
 * @param value jsonbの値
 * @returns ジャンルの一覧
 */
export function parseProgramGenres(value: unknown): ProgramGenre[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => {
    if (typeof item !== 'object' || item === null) return [];
    const { lv1, lv2 } = item as { lv1?: unknown; lv2?: unknown };
    if (typeof lv1 !== 'number') return [];
    return [typeof lv2 === 'number' ? { lv1, lv2 } : { lv1 }];
  });
}

/**
 * 通販の番組か。ジャンルのどれかが通販なら通販の番組とする。
 *
 * @param genres 番組のジャンル
 * @returns 通販の番組ならtrue
 */
export const isShoppingProgram = (genres: readonly ProgramGenre[]): boolean =>
  genres.some((g) => g.lv1 === SHOPPING_GENRE.lv1 && g.lv2 === SHOPPING_GENRE.lv2);

/** 確かめの候補の番組。seriesKeyは同じ番組（シリーズ）を見分ける値（シリーズのid、なければ番組名） */
export interface CheckCandidateProgram {
  /** 同じ番組（シリーズ）を見分ける値 */
  seriesKey: string;
  /** 番組のジャンル */
  genres: readonly ProgramGenre[];
}

/**
 * シリーズを見分ける値を作る。
 *
 * @param program 番組のシリーズのidと番組名
 * @returns シリーズのidがあれば`series:<id>`、なければ`name:<番組名>`
 */
export const checkSeriesKey = (program: { seriesId: number | null; name: string }): string =>
  program.seriesId === null ? `name:${program.name}` : `series:${program.seriesId}`;

/**
 * 番組の主なジャンル（最初に並ぶ大分類）を返す。
 *
 * @param genres 番組のジャンル
 * @returns 大分類。なければnull
 */
const primaryGenre = (genres: readonly ProgramGenre[]): number | null => genres[0]?.lv1 ?? null;

/**
 * 確かめに使う録画を、使いたい順に並べる（新しい順の候補を受け、先頭からcount本を返す）。
 * 通販の番組は外す。解析に使った番組とすでに選んだ番組から、ジャンルもシリーズも違うもの → シリーズの違うもの →
 * そのほか（同じ番組の別の回）の順に、同じ段の中では新しいものから選ぶ。
 *
 * @param candidates 新しい順の候補
 * @param source 解析に使った番組。なければnull
 * @param count 選ぶ本数
 * @returns 選んだ録画（使いたい順）
 */
export function rankCheckCandidates<T extends CheckCandidateProgram>(
  candidates: readonly T[],
  source: CheckCandidateProgram | null,
  count: number,
): T[] {
  const pool = candidates.filter((c) => !isShoppingProgram(c.genres));
  const seenSeries = new Set<string>(source === null ? [] : [source.seriesKey]);
  const sourceGenre = source === null ? null : primaryGenre(source.genres);
  const seenGenres = new Set<number>(sourceGenre === null ? [] : [sourceGenre]);
  const picked: T[] = [];
  const tierOf = (c: T): number => {
    if (seenSeries.has(c.seriesKey)) return 2;
    const genre = primaryGenre(c.genres);
    return genre !== null && !seenGenres.has(genre) ? 0 : 1;
  };
  while (picked.length < count) {
    let best: T | undefined;
    let bestTier = 3;
    for (const candidate of pool) {
      if (picked.includes(candidate)) continue;
      const tier = tierOf(candidate);
      if (tier < bestTier) {
        best = candidate;
        bestTier = tier;
        if (tier === 0) break;
      }
    }
    if (best === undefined) break;
    picked.push(best);
    seenSeries.add(best.seriesKey);
    const genre = primaryGenre(best.genres);
    if (genre !== null) seenGenres.add(genre);
  }
  return picked;
}
