import { describe, expect, it } from 'vitest';
import { thumbnailSeekSec } from './thumbnail-position';

const cm = (ranges: [number, number][], fileOriginPts: number | null = 1000) => ({
  segments: ranges.map(([s, e]) => ({ startMs: s * 1000, endMs: e * 1000 })),
  originPts: 1000,
  fileOriginPts,
});

describe('thumbnailSeekSec（CMの解析がない）', () => {
  it('長さの10 % と60秒の遅いほう', () => {
    expect(thumbnailSeekSec(3000)).toBe(300);
    expect(thumbnailSeekSec(1500)).toBe(150);
    expect(thumbnailSeekSec(1200)).toBe(120);
    expect(thumbnailSeekSec(600)).toBe(60);
  });
  it('120秒より短い番組は長さの半分に収める', () => {
    expect(thumbnailSeekSec(100)).toBe(50);
    expect(thumbnailSeekSec(30)).toBe(15);
  });
  it('長さが分からなければ1秒', () => {
    expect(thumbnailSeekSec(null)).toBe(1);
    expect(thumbnailSeekSec(0, cm([]))).toBe(1);
  });
});

describe('thumbnailSeekSec（CMの解析がある）', () => {
  it('頭がCMなら、最初の本編の区間の頭から30秒', () => {
    expect(
      thumbnailSeekSec(
        1800,
        cm([
          [0, 90],
          [600, 700],
        ]),
      ),
    ).toBe(120);
  });
  it('頭が本編なら、頭から30秒', () => {
    expect(thumbnailSeekSec(1800, cm([[600, 700]]))).toBe(30);
  });
  it('冒頭の短い本編の区間は飛ばす', () => {
    expect(thumbnailSeekSec(1800, cm([[40, 100]]))).toBe(130);
  });
  it('十分な長さの区間がなければ、いちばん長い区間の真ん中（45秒が収まる位置）', () => {
    // 本編は 0〜20秒、50〜110秒（60秒）、130〜180秒
    expect(
      thumbnailSeekSec(
        180,
        cm([
          [20, 50],
          [110, 130],
        ]),
      ),
    ).toBe(57.5);
  });
  it('全部がCMなら、解析がないときと同じ', () => {
    expect(thumbnailSeekSec(1200, cm([[0, 1200]]))).toBe(120);
  });
  it('区間の原点とファイルの原点が違うと、その差だけ秒がずれる', () => {
    // ファイルの0秒は区間の原点より0.5秒（45000）遅い：CMは99.5秒まで
    const shifted = { ...cm([[0, 100]]), fileOriginPts: 1000 + 45000 };
    expect(thumbnailSeekSec(1800, shifted)).toBeCloseTo(129.5, 3);
  });
  it('ファイルの原点が分からなければ差を0とする', () => {
    expect(thumbnailSeekSec(1800, cm([[0, 100]], null))).toBe(130);
  });
  it('順不同の区間でも同じ', () => {
    expect(
      thumbnailSeekSec(
        1800,
        cm([
          [600, 700],
          [0, 90],
        ]),
      ),
    ).toBe(120);
  });
});

describe('thumbnailSeekSec（頭に番組の前がある）', () => {
  it('CMの解析がない：番組の始まりから数えた位置を、頭の分あとにずらす', () => {
    // ファイルは3300秒、頭の300秒が番組の前。番組の長さ3000秒の10 % = 300秒を、頭の分あとにずらす
    expect(thumbnailSeekSec(3300, null, 300)).toBe(600);
  });
  it('CMの解析がある：頭の分はCMと同じに飛ばす', () => {
    expect(thumbnailSeekSec(1800, cm([[600, 700]]), 300)).toBe(330);
  });
  it('頭が長さ以上なら、頭は無いものとして扱う', () => {
    expect(thumbnailSeekSec(600, null, 600)).toBe(60);
  });
});
