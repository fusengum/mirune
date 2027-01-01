import { describe, expect, it } from 'vitest';
import {
  type QualityParams,
  builtinEncodeProfiles,
  encodeProfileInputSchema,
  hasCatchAllProfile,
  isChangedFromBuiltin,
  overlappingGenres,
} from './index';

const quality: QualityParams = {
  high: { qvbr: 32 },
  standard: { qvbr: 36 },
  long: { qvbr: 40 },
};
const input = (overrides: Record<string, unknown> = {}) => ({
  name: '音楽',
  genreLv1: [4],
  fpsMode: 'cfr60',
  deinterlace: 'bwdif',
  qualityParams: quality,
  ...overrides,
});

describe('encodeProfileInputSchema', () => {
  it('名前の前後の空白を除き、ジャンルを重複なしの昇順にする', () => {
    const parsed = encodeProfileInputSchema.parse(input({ name: ' 音楽 ', genreLv1: [4, 0, 4] }));
    expect(parsed.name).toBe('音楽');
    expect(parsed.genreLv1).toEqual([0, 4]);
  });

  it('空の名前、長すぎる名前、知らないジャンルは拒む', () => {
    expect(encodeProfileInputSchema.safeParse(input({ name: '  ' })).success).toBe(false);
    expect(encodeProfileInputSchema.safeParse(input({ name: 'あ'.repeat(41) })).success).toBe(
      false,
    );
    expect(encodeProfileInputSchema.safeParse(input({ genreLv1: [13] })).success).toBe(false);
    expect(encodeProfileInputSchema.safeParse(input({ genreLv1: [] })).success).toBe(true);
  });

  it('画質の値は0〜51の整数、解像度は偶数の幅と高さ', () => {
    const withHigh = (high: unknown) =>
      encodeProfileInputSchema.safeParse(input({ qualityParams: { ...quality, high } })).success;
    expect(withHigh({ qvbr: 52 })).toBe(false);
    expect(withHigh({ qvbr: -1 })).toBe(false);
    expect(withHigh({ qvbr: 30.5 })).toBe(false);
    expect(withHigh({ qvbr: 30, scale: { width: 1280, height: 720 } })).toBe(true);
    expect(withHigh({ qvbr: 30, scale: { width: 1281, height: 720 } })).toBe(false);
    expect(withHigh({ qvbr: 30, scale: { width: 0, height: 720 } })).toBe(false);
  });

  it('コマ数の扱いとインターレース解除は決まった値のみ', () => {
    expect(encodeProfileInputSchema.safeParse(input({ fpsMode: 'vfr' })).success).toBe(true);
    expect(encodeProfileInputSchema.safeParse(input({ fpsMode: 'x' })).success).toBe(false);
    expect(encodeProfileInputSchema.safeParse(input({ deinterlace: 'x' })).success).toBe(false);
  });

  it('追加の指定（外部コマンドの生の引数）は受け付けても無視する', () => {
    const parsed = encodeProfileInputSchema.parse(input({ extraArgs: ['--bad'] }));
    expect('extraArgs' in parsed).toBe(false);
  });
});

describe('isChangedFromBuiltin', () => {
  const anime = builtinEncodeProfiles[0];
  const news = builtinEncodeProfiles[3];
  if (anime === undefined || news === undefined) throw new Error('同梱の設定がない');

  it('同梱の値のままならfalse。値を変えたらtrue', () => {
    expect(isChangedFromBuiltin(anime)).toBe(false);
    expect(isChangedFromBuiltin({ ...anime, deinterlace: 'bob' })).toBe(true);
    expect(isChangedFromBuiltin({ ...anime, genreLv1: [7, 3] })).toBe(true);
    expect(
      isChangedFromBuiltin({
        ...anime,
        qualityParams: { ...anime.qualityParams, high: { qvbr: 30 } },
      }),
    ).toBe(true);
    expect(
      isChangedFromBuiltin({
        ...anime,
        qualityParams: {
          ...anime.qualityParams,
          long: { qvbr: 40, scale: { width: 1280, height: 720 } },
        },
      }),
    ).toBe(true);
  });

  it('ジャンルの並びは関係ない', () => {
    expect(isChangedFromBuiltin({ ...news, genreLv1: [2, 0] })).toBe(false);
  });

  it('追加した設定（同梱にない名前）はfalse', () => {
    expect(isChangedFromBuiltin({ ...anime, name: '音楽' })).toBe(false);
  });
});

describe('hasCatchAllProfileとoverlappingGenres', () => {
  it('ジャンルが空の設定が1つあるか', () => {
    expect(hasCatchAllProfile(builtinEncodeProfiles)).toBe(true);
    expect(hasCatchAllProfile(builtinEncodeProfiles.filter((p) => p.genreLv1.length > 0))).toBe(
      false,
    );
  });

  it('同じジャンルを持つ設定を、並び順で返す', () => {
    const overlaps = overlappingGenres([
      { id: 2, name: '追加', genreLv1: [7, 1], sortOrder: 6 },
      { id: 1, name: 'アニメ', genreLv1: [7], sortOrder: 1 },
      { id: 3, name: 'スポーツ', genreLv1: [1], sortOrder: 2 },
    ]);
    expect([...overlaps.entries()]).toEqual([
      [7, ['アニメ', '追加']],
      [1, ['スポーツ', '追加']],
    ]);
  });
});
