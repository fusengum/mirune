import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CAPTION_GENRES,
  isAllCaptionGenres,
  isCaptionTarget,
  normalizeCaptionGenres,
} from './caption-genres';
import { CM_GENRE_CHOICES } from './cm-genres';
import { parseSetting, settingDefinitions } from './settings';

/* 字幕を取り出すジャンルの判定（docs/design/caption-search.md §2.6）。番組のジャンルは架空のもの */

const NEWS = [{ lv1: 0x0, lv2: 0x0 }];
const DRAMA = [{ lv1: 0x3, lv2: 0x1 }];
const SHOPPING = [{ lv1: 0x2, lv2: 0x4 }];

describe('既定', () => {
  it('すべてのジャンル（選べる13個）', () => {
    expect([...DEFAULT_CAPTION_GENRES]).toEqual([...CM_GENRE_CHOICES]);
    expect(settingDefinitions['captions.genres'].default).toEqual([...CM_GENRE_CHOICES]);
    expect(isAllCaptionGenres(DEFAULT_CAPTION_GENRES)).toBe(true);
    expect(isAllCaptionGenres([0, 1, 2])).toBe(false);
  });

  it('既定では、ジャンルのない番組も通販の番組も対象', () => {
    expect(isCaptionTarget([], DEFAULT_CAPTION_GENRES)).toBe(true);
    expect(isCaptionTarget(SHOPPING, DEFAULT_CAPTION_GENRES)).toBe(true);
    expect(isCaptionTarget([{ lv1: 0xe }], DEFAULT_CAPTION_GENRES)).toBe(true);
  });
});

describe('判定', () => {
  it('複数のジャンルを持つ番組は、どれか1つでも選んでいれば対象。中分類は見ない', () => {
    const both = [...NEWS, ...DRAMA];
    expect(isCaptionTarget(both, [0x3])).toBe(true);
    expect(isCaptionTarget(both, [0x0])).toBe(true);
    expect(isCaptionTarget(both, [0x5])).toBe(false);
    expect(isCaptionTarget([{ lv1: 0x3, lv2: 0x9 }], [0x3])).toBe(true);
  });

  it('ジャンルのない番組と選べない大分類の番組は「その他」', () => {
    expect(isCaptionTarget([], [0xf])).toBe(true);
    expect(isCaptionTarget([], [0x3])).toBe(false);
    expect(isCaptionTarget([{ lv1: 0xd }], [0xf])).toBe(true);
  });

  it('何も選んでいなければ、どの番組も対象にしない', () => {
    expect(isCaptionTarget(DRAMA, [])).toBe(false);
    expect(isCaptionTarget([], [])).toBe(false);
  });
});

describe('設定の値', () => {
  it('整える：選べない番号を捨て、重なりを除いて小さい順に並べる', () => {
    expect(normalizeCaptionGenres([7, 3, 3, 12, 14, -1, 15, 5])).toEqual([3, 5, 7, 15]);
  });

  it('検査：選べない番号と大きすぎる配列は断る。空は許す', () => {
    expect(parseSetting('captions.genres', [])).toEqual([]);
    expect(parseSetting('captions.genres', [0, 15])).toEqual([0, 15]);
    expect(() => parseSetting('captions.genres', [12])).toThrow();
    expect(() => parseSetting('captions.genres', ['3'])).toThrow();
    expect(() =>
      parseSetting(
        'captions.genres',
        Array.from({ length: 14 }, () => 3),
      ),
    ).toThrow();
  });
});
