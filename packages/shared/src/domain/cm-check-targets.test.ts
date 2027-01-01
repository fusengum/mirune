import { describe, expect, it } from 'vitest';
import {
  checkSeriesKey,
  isShoppingProgram,
  parseProgramGenres,
  rankCheckCandidates,
} from './cm-check-targets';

/*
 * ロゴの確かめに使う録画の選び方（docs/design/cm-detection.md §4.19の1）。
 * 番組とジャンルは架空のもの。
 */

const program = (id: string, seriesKey: string, genres: { lv1: number; lv2?: number }[]) => ({
  id,
  seriesKey,
  genres,
});

const DRAMA = [{ lv1: 0x3, lv2: 0x1 }];
const ANIME = [{ lv1: 0x7, lv2: 0x0 }];
const INFO = [{ lv1: 0x2, lv2: 0x1 }];
const SHOPPING = [{ lv1: 0x2, lv2: 0x4 }];

describe('通販の番組', () => {
  it('大分類0x2・中分類0x4のジャンルがあれば通販', () => {
    expect(isShoppingProgram(SHOPPING)).toBe(true);
    expect(isShoppingProgram([{ lv1: 0x5, lv2: 0x0 }, ...SHOPPING])).toBe(true);
    expect(isShoppingProgram(INFO)).toBe(false);
    expect(isShoppingProgram([{ lv1: 0x2 }])).toBe(false);
    expect(isShoppingProgram([])).toBe(false);
  });

  it('programs.genresを読む（形の違う要素は捨てる）', () => {
    expect(parseProgramGenres([{ lv1: 2, lv2: 4 }, { lv1: 3 }, { lv2: 1 }, 'x', null])).toEqual([
      { lv1: 2, lv2: 4 },
      { lv1: 3 },
    ]);
    expect(parseProgramGenres(null)).toEqual([]);
  });

  it('シリーズのidがあればそれ、なければ番組名で見分ける', () => {
    expect(checkSeriesKey({ seriesId: 12, name: '暗闇の剣士 第5話' })).toBe('series:12');
    expect(checkSeriesKey({ seriesId: null, name: '朝の通販' })).toBe('name:朝の通販');
  });
});

describe('確かめに使う録画の順', () => {
  const source = program('src', 'series:1', DRAMA);

  it('通販の番組は選ばない', () => {
    const picked = rankCheckCandidates(
      [program('shop', 'name:生 ショッピング', SHOPPING), program('drama2', 'series:2', DRAMA)],
      source,
      2,
    );
    expect(picked.map((p) => p.id)).toEqual(['drama2']);
  });

  it('解析に使った番組とジャンルもシリーズも違うものを先に、新しいものから', () => {
    const picked = rankCheckCandidates(
      [
        program('shop', 'name:生 ショッピング', SHOPPING),
        program('drama-cn', 'series:2', DRAMA),
        program('same', 'series:1', DRAMA),
        program('anime', 'series:3', ANIME),
        program('info', 'series:4', INFO),
      ],
      source,
      2,
    );
    expect(picked.map((p) => p.id)).toEqual(['anime', 'info']);
  });

  it('選んだ番組どうしも、ジャンルの違うものを先にする', () => {
    const picked = rankCheckCandidates(
      [
        program('anime1', 'series:3', ANIME),
        program('anime2', 'series:5', ANIME),
        program('drama-cn', 'series:2', DRAMA),
        program('info', 'series:4', INFO),
      ],
      source,
      3,
    );
    expect(picked.map((p) => p.id)).toEqual(['anime1', 'info', 'anime2']);
  });

  it('足りなければシリーズの違う同じジャンル、最後に同じ番組の別の回', () => {
    const picked = rankCheckCandidates(
      [program('same', 'series:1', DRAMA), program('drama-cn', 'series:2', DRAMA)],
      source,
      2,
    );
    expect(picked.map((p) => p.id)).toEqual(['drama-cn', 'same']);
  });

  it('ジャンルの分からない番組は、シリーズが違えば2番目の段', () => {
    const picked = rankCheckCandidates(
      [program('unknown', 'series:9', []), program('anime', 'series:3', ANIME)],
      source,
      1,
    );
    expect(picked.map((p) => p.id)).toEqual(['anime']);
  });

  it('解析に使った番組が分からなければ、ジャンルとシリーズの違いだけで並べる', () => {
    const picked = rankCheckCandidates(
      [
        program('drama1', 'series:1', DRAMA),
        program('drama2', 'series:2', DRAMA),
        program('anime', 'series:3', ANIME),
      ],
      null,
      3,
    );
    expect(picked.map((p) => p.id)).toEqual(['drama1', 'anime', 'drama2']);
  });

  it('候補が足りなければあるだけ返す', () => {
    expect(rankCheckCandidates([], source, 2)).toEqual([]);
  });
});
