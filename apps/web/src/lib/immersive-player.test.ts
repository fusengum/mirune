import { describe, expect, it } from 'vitest';
import { isNearEnd, moreButtonText, togglePanel, watchTabs } from './immersive-player';

describe('isNearEnd', () => {
  it('終わりの30秒前から真になる', () => {
    expect(isNearEnd(5369, 5400)).toBe(false);
    expect(isNearEnd(5370, 5400)).toBe(true);
    expect(isNearEnd(5400, 5400)).toBe(true);
  });
  it('30秒以下の番組では出さない', () => {
    expect(isNearEnd(10, 30)).toBe(false);
  });
});

describe('moreButtonText', () => {
  it('映像の名前と解像度を「・」でつなぐ', () => {
    expect(moreButtonText('DR', '1080p')).toBe('DR・1080p');
    expect(moreButtonText('変換済み', null)).toBe('変換済み');
  });
});

describe('watchTabs', () => {
  it('ない番組ではシリーズと場面を出さない', () => {
    expect(watchTabs({ series: false, scene: false })).toEqual(['info']);
    expect(watchTabs({ series: true, scene: true })).toEqual(['scene', 'series', 'info']);
  });
});

describe('togglePanel', () => {
  it('同じタブなら閉じ、ちがうタブなら開いたまま替える', () => {
    const closed = { open: false, tab: 'info' as const };
    const open = togglePanel(closed, 'series');
    expect(open).toEqual({ open: true, tab: 'series' });
    expect(togglePanel(open, 'scene')).toEqual({ open: true, tab: 'scene' });
    expect(togglePanel(open, 'series').open).toBe(false);
  });
});
