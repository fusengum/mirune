import { describe, expect, it } from 'vitest';
import {
  type StoryboardMeta,
  isStoryboardFileName,
  storyboardCounts,
  storyboardInterval,
  storyboardMetaPath,
  storyboardSheetPath,
  storyboardTileAt,
} from './storyboard';

const meta = (over: Partial<StoryboardMeta> = {}): StoryboardMeta => ({
  version: 1,
  intervalSec: 10,
  tileWidth: 160,
  tileHeight: 90,
  cols: 10,
  rows: 10,
  count: 250,
  sheets: 3,
  shiftSec: 0,
  ...over,
});

describe('storyboardInterval', () => {
  it('2時間までは10秒おき', () => {
    expect(storyboardInterval(60)).toBe(10);
    expect(storyboardInterval(3600)).toBe(10);
    expect(storyboardInterval(7200)).toBe(10);
  });
  it('長い番組は5秒の単位で広げ、枚数を上限に収める', () => {
    expect(storyboardInterval(7201)).toBe(15);
    const hours = 6 * 3600;
    const interval = storyboardInterval(hours);
    expect(interval % 5).toBe(0);
    expect(Math.floor(hours / interval)).toBeLessThanOrEqual(720);
  });
});

describe('storyboardCounts', () => {
  it('サムネイルの数は切り捨て（1枚は必ず作る）、100枚ごとに画像を分ける', () => {
    expect(storyboardCounts(95, 10)).toEqual({ count: 9, sheets: 1 });
    expect(storyboardCounts(1000, 10)).toEqual({ count: 100, sheets: 1 });
    expect(storyboardCounts(1010, 10)).toEqual({ count: 101, sheets: 2 });
    expect(storyboardCounts(3, 10)).toEqual({ count: 1, sheets: 1 });
  });
  it('長さが読めなければサムネイルなし', () => {
    expect(storyboardCounts(0, 10)).toBeNull();
    expect(storyboardCounts(Number.NaN, 10)).toBeNull();
  });
});

describe('storyboardTileAt', () => {
  it('一番近いサムネイルを、行・列・画像に直す', () => {
    expect(storyboardTileAt(meta(), 0)).toEqual({ sheet: 0, col: 0, row: 0 });
    expect(storyboardTileAt(meta(), 14)).toEqual({ sheet: 0, col: 1, row: 0 });
    expect(storyboardTileAt(meta(), 16)).toEqual({ sheet: 0, col: 2, row: 0 });
    expect(storyboardTileAt(meta(), 100)).toEqual({ sheet: 0, col: 0, row: 1 });
    expect(storyboardTileAt(meta(), 1000)).toEqual({ sheet: 1, col: 0, row: 0 });
  });
  it('範囲の外は両端のサムネイル', () => {
    expect(storyboardTileAt(meta(), -5)).toEqual({ sheet: 0, col: 0, row: 0 });
    // 249番目 = 3枚目の50番目（5行目の10列目 = 行4、列9）
    expect(storyboardTileAt(meta(), 99999)).toEqual({ sheet: 2, col: 9, row: 4 });
  });
  it('再生の秒に、DRの先頭のずれを足してファイルの時刻にする', () => {
    // 再生の14.7秒 + 0.4 = 15.1秒 → 2番目（ずれなしなら14.7秒で1番目）
    expect(storyboardTileAt(meta({ shiftSec: 0.4 }), 14.7).col).toBe(2);
    expect(storyboardTileAt(meta(), 14.7).col).toBe(1);
  });
});

describe('ファイル名', () => {
  it('実体の拡張子を取った名前に付け、実体と一緒に消す名前を見分ける', () => {
    expect(storyboardMetaPath('/a/b/x.ts')).toBe('/a/b/x.sb.json');
    expect(storyboardSheetPath('/a/b/x.ts', 2)).toBe('/a/b/x.sb-2.jpg');
    expect(isStoryboardFileName('/a/b/x.ts', 'x.sb.json')).toBe(true);
    expect(isStoryboardFileName('/a/b/x.ts', 'x.sb-12.jpg')).toBe(true);
    expect(isStoryboardFileName('/a/b/x.ts', 'x.jpg')).toBe(false);
    expect(isStoryboardFileName('/a/b/x.ts', 'xy.sb.json')).toBe(false);
    expect(isStoryboardFileName('/a/b/x.ts', 'x.sb-1.jpg.tmp')).toBe(false);
  });
});
