import { describe, expect, it } from 'vitest';
import { parseSearchFilter, savedSearchQuery, searchHref } from './search';

describe('検索のURL', () => {
  it('playableは既定で選択、playable=0で外れ、playable=1も選択', () => {
    expect(parseSearchFilter({ q: 'a' }).playableOnly).toBe(true);
    expect(parseSearchFilter({ q: 'a', playable: '0' }).playableOnly).toBe(false);
    expect(parseSearchFilter({ q: 'a', playable: '1' }).playableOnly).toBe(true);
  });

  it('並びはsort=oldのみ古い順、表示はview=listのみリスト', () => {
    expect(parseSearchFilter({ q: 'a' }).sort).toBe('new');
    expect(parseSearchFilter({ q: 'a', sort: 'old' }).sort).toBe('old');
    expect(parseSearchFilter({ q: 'a', sort: 'x' }).sort).toBe('new');
    expect(parseSearchFilter({ q: 'a' }).view).toBe('grid');
    expect(parseSearchFilter({ q: 'a', view: 'list' }).view).toBe('list');
  });

  it('外した状態は、ページ送り・並び・表示を変えても保たれる', () => {
    const f = parseSearchFilter({ q: 'a', playable: '0' });
    expect(searchHref(f, { page: 2 })).toBe('/search?q=a&playable=0&page=2');
    expect(searchHref(f, { sort: 'old' })).toBe('/search?q=a&playable=0&sort=old');
    expect(searchHref(f, { view: 'list' })).toBe('/search?q=a&playable=0&view=list');
  });

  it('既定（新しい順・サムネイル・再生できるもののみ）はURLに書かない', () => {
    expect(searchHref(parseSearchFilter({ q: 'a' }))).toBe('/search?q=a');
  });

  it('保存する問い合わせにpage・view・programを含めない', () => {
    const f = parseSearchFilter({ q: 'a', genre: '7', view: 'list', page: '3', sort: 'old' });
    expect(savedSearchQuery(f)).toBe('q=a&genre=7&sort=old');
  });

  it('条件がなければ保存する問い合わせは空', () => {
    expect(savedSearchQuery(parseSearchFilter({}))).toBe('');
  });
});
