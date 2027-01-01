import { describe, expect, it } from 'vitest';
import { immersiveRowWhen, immersiveSearchHref, showsKeepStatus } from './immersive-list';

describe('immersiveSearchHref', () => {
  it('語があれば検索語を付ける（前後の空白は除く。記号は符号化する）', () => {
    expect(immersiveSearchHref('  ニュース ')).toBe(`/search?q=${encodeURIComponent('ニュース')}`);
    expect(immersiveSearchHref('a&b=c')).toBe('/search?q=a%26b%3Dc');
  });
  it('空白のみは検索の画面', () => {
    expect(immersiveSearchHref('')).toBe('/search');
    expect(immersiveSearchHref(' 　')).toBe('/search');
  });
});

describe('showsKeepStatus', () => {
  it('DRのコピーが途中か失敗のときのみ', () => {
    for (const state of ['pending', 'copying', 'failed', 'missed']) {
      expect(showsKeepStatus(state)).toBe(true);
    }
    for (const state of ['copied', null, undefined]) expect(showsKeepStatus(state)).toBe(false);
  });
});

describe('immersiveRowWhen', () => {
  it('局、全角の空白、日時の順', () => {
    expect(immersiveRowWhen('NHK総合', new Date('2026-11-05T12:00:00Z'))).toBe(
      'NHK総合\u3000' + '11/5（木）21:00',
    );
  });
});
