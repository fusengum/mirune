import { describe, expect, it } from 'vitest';
import {
  SAVED_SEARCH_EDIT,
  SAVED_SEARCH_LABEL,
  SAVED_SEARCH_SAVE,
  SAVED_SEARCH_SAVED,
  savedSearchMessages,
} from './search-messages';
import { checkSavedSearchName, defaultSavedSearchName } from './saved-searches';
import { parseSearchFilter } from './search';

const INTERNAL = /ring|TS\b|HEVC|mirakc|EPG|query|セッション|キュー|ジョブ/i;

describe('よく検索する条件の名前', () => {
  it('前後の空白を切る', () => {
    expect(checkSavedSearchName('  アニメ  ')).toEqual({ ok: true, name: 'アニメ' });
  });

  it('空・空白のみはempty', () => {
    expect(checkSavedSearchName('')).toEqual({ ok: false, error: 'empty' });
    expect(checkSavedSearchName(' 　 ')).toEqual({ ok: false, error: 'empty' });
    expect(checkSavedSearchName(undefined)).toEqual({ ok: false, error: 'empty' });
  });

  it('41文字はtoo_long、絵文字を含む40文字はok', () => {
    expect(checkSavedSearchName('あ'.repeat(41))).toEqual({ ok: false, error: 'too_long' });
    const forty = '🎬' + 'あ'.repeat(39);
    expect(checkSavedSearchName(forty)).toEqual({ ok: true, name: forty });
  });
});

describe('よく検索する条件の既定の名前', () => {
  it('語があれば語（ジャンルは足さない）', () => {
    const f = parseSearchFilter({ q: 'アニメ', genre: '7' });
    expect(defaultSavedSearchName(f, null, 'アニメ・特撮')).toBe('アニメ');
  });

  it('語がなければジャンル、局があれば「・局名」を足す', () => {
    const f = parseSearchFilter({ genre: '8', channel: '3' });
    expect(defaultSavedSearchName(f, 'BSほしぞら', 'ドキュメンタリー・教養')).toBe(
      'ドキュメンタリー・教養・BSほしぞら',
    );
  });

  it('語・ジャンル・局がなければ「検索条件」', () => {
    expect(defaultSavedSearchName(parseSearchFilter({}), null, null)).toBe('検索条件');
  });

  it('40文字で切る', () => {
    const f = parseSearchFilter({ q: 'あ'.repeat(50) });
    expect(Array.from(defaultSavedSearchName(f, null, null))).toHaveLength(40);
  });
});

describe('よく検索する条件の文言', () => {
  it('案内はですます調で内部の言葉を出さない', () => {
    for (const text of Object.values(savedSearchMessages)) {
      expect(text).toMatch(/。$/);
      expect(text).not.toMatch(INTERNAL);
    }
    for (const text of [
      SAVED_SEARCH_LABEL,
      SAVED_SEARCH_SAVE,
      SAVED_SEARCH_SAVED,
      SAVED_SEARCH_EDIT,
    ]) {
      expect(text).not.toMatch(/。$/);
      expect(text).not.toMatch(INTERNAL);
    }
  });
});
