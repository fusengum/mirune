import { describe, expect, it } from 'vitest';
import {
  CM_GENRE_CHOICES,
  DEFAULT_CM_GENRES,
  cmGenresOfProgram,
  isCmDetectionTarget,
  isCmGenreSelected,
  normalizeCmGenres,
} from './cm-genres';
import { parseSetting, settingDefinitions } from './settings';

/*
 * CM解析するジャンルの判定（docs/design/cm-detection.md §4.23）。番組のジャンルは架空のもの。
 */

const DRAMA = [{ lv1: 0x3, lv2: 0x1 }];
const NEWS = [{ lv1: 0x0, lv2: 0x0 }];
const SHOPPING = [{ lv1: 0x2, lv2: 0x4 }];
const INFO = [{ lv1: 0x2, lv2: 0x1 }];

describe('既定', () => {
  it('よく見るジャンル（ドラマ、アニメ・特撮、バラエティ、映画）のみ', () => {
    expect([...DEFAULT_CM_GENRES]).toEqual([0x3, 0x5, 0x6, 0x7]);
    expect(settingDefinitions['cm.genres'].default).toEqual([0x3, 0x5, 0x6, 0x7]);
  });

  it.each([
    [0x0, 'ニュース・報道', false],
    [0x1, 'スポーツ', false],
    [0x2, '情報・ワイドショー', false],
    [0x3, 'ドラマ', true],
    [0x4, '音楽', false],
    [0x5, 'バラエティ', true],
    [0x6, '映画', true],
    [0x7, 'アニメ・特撮', true],
    [0x8, 'ドキュメンタリー・教養', false],
    [0x9, '劇場・公演', false],
    [0xa, '趣味・教育', false],
    [0xb, '福祉', false],
    [0xf, 'その他', false],
  ])('大分類%i（%s）は対象にするか：%s', (lv1, _name, expected) => {
    expect(isCmDetectionTarget([{ lv1 }], DEFAULT_CM_GENRES)).toBe(expected);
  });
});

describe('設定の値', () => {
  it('選べる番号は0x0〜0xBと0xF', () => {
    expect([...CM_GENRE_CHOICES]).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 15]);
  });

  it('整える：選べない番号を捨て、重なりを除いて小さい順に並べる', () => {
    expect(normalizeCmGenres([7, 3, 3, 12, 14, -1, 15, 5])).toEqual([3, 5, 7, 15]);
    expect(normalizeCmGenres([])).toEqual([]);
  });

  it('設定の検査：選べない番号と大きすぎる配列は断る。空は許す', () => {
    expect(parseSetting('cm.genres', [])).toEqual([]);
    expect(parseSetting('cm.genres', [3, 15])).toEqual([3, 15]);
    expect(() => parseSetting('cm.genres', [12])).toThrow();
    expect(() => parseSetting('cm.genres', ['3'])).toThrow();
    expect(() =>
      parseSetting(
        'cm.genres',
        Array.from({ length: 14 }, () => 3),
      ),
    ).toThrow();
  });
});

describe('番組の判定', () => {
  it('複数のジャンルを持つ番組は、どれか1つでも選んでいれば対象', () => {
    const both = [...NEWS, ...DRAMA];
    expect(isCmDetectionTarget(both, [0x3])).toBe(true);
    expect(isCmDetectionTarget(both, [0x0])).toBe(true);
    expect(isCmDetectionTarget(both, [0x5])).toBe(false);
    expect(isCmGenreSelected([{ lv1: 0x1 }, { lv1: 0x4 }, { lv1: 0x7 }], [0x7])).toBe(true);
  });

  it('同じ大分類の中分類が違っても、大分類で決まる', () => {
    expect(isCmDetectionTarget([{ lv1: 0x3, lv2: 0x0 }], [0x3])).toBe(true);
    expect(isCmDetectionTarget([{ lv1: 0x3 }], [0x3])).toBe(true);
  });

  it('ジャンルのない番組は「その他」と同じに扱う', () => {
    expect(cmGenresOfProgram([])).toEqual([0xf]);
    expect(isCmDetectionTarget([], DEFAULT_CM_GENRES)).toBe(false);
    expect(isCmDetectionTarget([], [0xf])).toBe(true);
    expect(isCmDetectionTarget([], [0x3])).toBe(false);
  });

  it('選べない大分類（予備・拡張）のジャンルも「その他」として数える', () => {
    expect(cmGenresOfProgram([{ lv1: 0xe, lv2: 0x1 }])).toEqual([0xf]);
    expect(cmGenresOfProgram([{ lv1: 0xc }, { lv1: 0x3 }])).toEqual([0x3, 0xf]);
    expect(isCmDetectionTarget([{ lv1: 0xe }], [0xf])).toBe(true);
  });

  it('通販の番組は、ジャンルを選んでいても対象にしない', () => {
    const everything = [...CM_GENRE_CHOICES];
    expect(isCmDetectionTarget(SHOPPING, everything)).toBe(false);
    // 情報・ワイドショーを選んでいても、中分類が通販の番組は外す。ほかの情報番組は対象
    expect(isCmDetectionTarget(SHOPPING, [0x2])).toBe(false);
    expect(isCmDetectionTarget(INFO, [0x2])).toBe(true);
    // 別のジャンルを併せ持っていても、通販のジャンルがあれば外す
    expect(isCmDetectionTarget([...DRAMA, ...SHOPPING], everything)).toBe(false);
  });

  it('何も選んでいなければ、どの番組も対象にしない', () => {
    expect(isCmDetectionTarget(DRAMA, [])).toBe(false);
    expect(isCmDetectionTarget([], [])).toBe(false);
  });
});
