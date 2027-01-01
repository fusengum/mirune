import { describe, expect, it } from 'vitest';
import { slideFrom } from './settings-motion';
import { sectionIndex } from './settings-nav';

describe('slideFrom', () => {
  it('最初に開いたときと、下の項目へ移るときは下から', () => {
    expect(slideFrom(null, 3)).toBe('below');
    expect(slideFrom(1, 4)).toBe('below');
  });
  it('上の項目へ移るときは上から', () => {
    expect(slideFrom(4, 1)).toBe('above');
  });
  it('同じ項目の読み直しは下から', () => {
    expect(slideFrom(2, 2)).toBe('below');
  });
});

describe('sectionIndex', () => {
  it('目次の並び（概要が先頭、詳しい設定は後ろ）で数える', () => {
    expect(sectionIndex('overview')).toBe(0);
    expect(sectionIndex('recording')).toBeLessThan(sectionIndex('notify'));
    expect(sectionIndex('notify')).toBeLessThan(sectionIndex('rules'));
    expect(sectionIndex('unknown')).toBe(-1);
  });
});
