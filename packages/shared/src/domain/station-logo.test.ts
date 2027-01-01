import { describe, expect, it } from 'vitest';
import { LOGO_DISPLAY_TYPES, logoDisplayRank, normalizeLogoId, readPngSize } from './station-logo';

describe('局ロゴのID', () => {
  it('0はNHKの正しいID。nullとundefinedだけを「なし」にする', () => {
    expect(normalizeLogoId(0)).toBe(0);
    expect(normalizeLogoId(17)).toBe(17);
    expect(normalizeLogoId(null)).toBeNull();
    expect(normalizeLogoId(undefined)).toBeNull();
  });

  it('負の値、小数、範囲外は「なし」', () => {
    expect(normalizeLogoId(-1)).toBeNull();
    expect(normalizeLogoId(1.5)).toBeNull();
    expect(normalizeLogoId(70_000)).toBeNull();
  });
});

describe('番組表に出す種類', () => {
  it('5（64×36）を先に、次に3（72×36）。ほかの種類は出さない', () => {
    expect(LOGO_DISPLAY_TYPES).toEqual([5, 3]);
    expect(logoDisplayRank(5)).toBe(0);
    expect(logoDisplayRank(3)).toBe(1);
    for (const other of [0, 1, 2, 4]) expect(logoDisplayRank(other)).toBeNull();
  });
});

describe('readPngSize', () => {
  // 幅64、高さ36のIHDRだけを持つPNGの先頭
  const head = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]),
    Buffer.from('IHDR', 'latin1'),
    Buffer.from([0, 0, 0, 64, 0, 0, 0, 36, 8, 3, 0, 0, 0]),
  ]);

  it('IHDRから幅と高さを読む', () => {
    expect(readPngSize(head)).toEqual({ width: 64, height: 36 });
  });

  it('PNGでないもの、短すぎるものはnull', () => {
    expect(readPngSize(Buffer.from('GIF89a'))).toBeNull();
    expect(readPngSize(head.subarray(0, 20))).toBeNull();
    expect(readPngSize(Buffer.alloc(40))).toBeNull();
  });
});
