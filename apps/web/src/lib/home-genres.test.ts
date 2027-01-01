import { describe, expect, it } from 'vitest';
import { homeGenreChoices, homeGenresSaveSchema, normalizeHomeGenres } from './home-genres';
import { initialOrder, moveGenre } from '../components/settings/HomeGenresCard';

describe('ホームのジャンルの設定', () => {
  it('選べる大分類は、CM解析するジャンルと同じ13個（予備と拡張は除く）', () => {
    const choices = homeGenreChoices();
    expect(choices.map((c) => c.lv1)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 15]);
    expect(choices.find((c) => c.lv1 === 7)?.name).toBe('アニメ・特撮');
  });

  it('保存の入力：null（自動）と並べる順の配列を受け、選べない番号・重なり・空は断る', () => {
    expect(homeGenresSaveSchema.safeParse({ genres: null }).success).toBe(true);
    expect(homeGenresSaveSchema.safeParse({ genres: [7, 3, 0] }).data).toEqual({
      genres: [7, 3, 0],
    });
    expect(homeGenresSaveSchema.safeParse({ genres: [12] }).success).toBe(false);
    expect(homeGenresSaveSchema.safeParse({ genres: [7, 7] }).success).toBe(false);
    expect(homeGenresSaveSchema.safeParse({ genres: [] }).success).toBe(false);
    expect(homeGenresSaveSchema.safeParse({ genres: [7], extra: 1 }).success).toBe(false);
  });

  it('保存してある値は、順を保ったまま選べない番号と重なりを除く。何も残らなければ自動', () => {
    expect(normalizeHomeGenres([7, 3, 7, 13, '1', 0])).toEqual([7, 3, 0]);
    expect(normalizeHomeGenres([14])).toBeNull();
    expect(normalizeHomeGenres(null)).toBeNull();
    expect(normalizeHomeGenres({})).toBeNull();
  });

  it('カードの並び：保存した順を先に、残りは番号の順。上下に1つずつ動かす', () => {
    const choices = homeGenreChoices();
    expect(initialOrder(choices, [7, 3]).slice(0, 4)).toEqual([7, 3, 0, 1]);
    expect(initialOrder(choices, null).slice(0, 3)).toEqual([0, 1, 2]);
    expect(moveGenre([7, 3, 0], 1, -1)).toEqual([3, 7, 0]);
    expect(moveGenre([7, 3, 0], 1, 1)).toEqual([7, 0, 3]);
    expect(moveGenre([7, 3, 0], 0, -1)).toEqual([7, 3, 0]);
    expect(moveGenre([7, 3, 0], 2, 1)).toEqual([7, 3, 0]);
  });
});
