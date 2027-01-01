import { describe, expect, it } from 'vitest';
import type { StoryboardMeta } from '@mirune/shared/playback';
import { storyboardSheetUrl, storyboardTileForLine, storyboardTileStyle } from './storyboard-view';

const meta: StoryboardMeta = {
  version: 1,
  intervalSec: 10,
  tileWidth: 160,
  tileHeight: 90,
  cols: 10,
  rows: 10,
  count: 250,
  sheets: 3,
  shiftSec: 0,
};

describe('storyboardTileForLine', () => {
  it('線の秒を録画の秒にして、絵を引く（録画が線の600秒から始まるとき）', () => {
    const span = { shiftSec: 600, fromSec: 600, toSec: 1800 };
    // 線の650秒 = 録画の50秒 = 5番目
    expect(storyboardTileForLine(meta, span, 650)).toEqual({ sheet: 0, col: 5, row: 0 });
    expect(storyboardTileForLine(meta, span, 600)).toEqual({ sheet: 0, col: 0, row: 0 });
  });
  it('いまの録画の外（録画が分かれた番組のほかの録画、録画がない区間）は絵がない', () => {
    const span = { shiftSec: 600, fromSec: 600, toSec: 1800 };
    expect(storyboardTileForLine(meta, span, 599)).toBeNull();
    expect(storyboardTileForLine(meta, span, 1801)).toBeNull();
  });
  it('録画が1つの線では、線の秒がそのまま録画の秒', () => {
    expect(storyboardTileForLine(meta, { shiftSec: 0, fromSec: 0, toSec: 2500 }, 1000)).toEqual({
      sheet: 1,
      col: 0,
      row: 0,
    });
  });
});

describe('storyboardTileStyle', () => {
  it('画像を列・行の数だけ拡大し、絵の位置に寄せる', () => {
    expect(storyboardTileStyle(meta, { sheet: 0, col: 0, row: 0 })).toEqual({
      backgroundSize: '1000% 1000%',
      backgroundPosition: '0.0000% 0.0000%',
    });
    expect(storyboardTileStyle(meta, { sheet: 0, col: 9, row: 9 }).backgroundPosition).toBe(
      '100.0000% 100.0000%',
    );
    expect(storyboardTileStyle(meta, { sheet: 0, col: 3, row: 0 }).backgroundPosition).toBe(
      '33.3333% 0.0000%',
    );
  });
});

describe('storyboardSheetUrl', () => {
  it('実体と画像の番号から、配るURLを作る', () => {
    expect(storyboardSheetUrl(12, 2)).toBe('/api/storyboards/12/2');
  });
});
