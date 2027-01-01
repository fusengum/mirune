import { describe, expect, it } from 'vitest';
import { currentSavedId, showResultHead } from './search-page';
import { parseSearchFilter } from './search';

describe('結果の上の段', () => {
  it('語も条件もないときは出さない（再生できるもののみを外しただけでも出さない）', () => {
    expect(showResultHead(parseSearchFilter({}))).toBe(false);
    expect(showResultHead(parseSearchFilter({ playable: '0' }))).toBe(false);
    expect(showResultHead(parseSearchFilter({ q: 'a' }))).toBe(true);
    expect(showResultHead(parseSearchFilter({ genre: '7' }))).toBe(true);
  });
});

describe('今の条件のラベル', () => {
  const saved = [
    { id: 1, name: 'a', query: 'q=a' },
    { id: 2, name: 'b', query: 'q=b&playable=0' },
  ];

  it('表示・ページ・開いている番組がちがっても、同じ条件のラベル', () => {
    expect(currentSavedId(saved, parseSearchFilter({ q: 'a', view: 'list', page: '2' }))).toBe(1);
    expect(currentSavedId(saved, parseSearchFilter({ q: 'b', playable: '0' }))).toBe(2);
  });

  it('条件がちがえばnull', () => {
    expect(currentSavedId(saved, parseSearchFilter({ q: 'b' }))).toBeNull();
    expect(currentSavedId(saved, parseSearchFilter({}))).toBeNull();
  });
});
