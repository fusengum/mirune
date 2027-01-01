import { describe, expect, it } from 'vitest';
import {
  ALWAYS_KEEP_BADGE,
  ALWAYS_KEEP_LIST_EMPTY,
  ALWAYS_KEEP_LIST_LEAD,
  ALWAYS_KEEP_OFF,
  ALWAYS_KEEP_ON,
  alwaysKeepMessageFor,
  alwaysKeepMessages,
  alwaysKeepStateNote,
  playableCountText,
} from './series-messages';
import {
  SEARCH_EMPTY_QUERY,
  SEARCH_PLAYABLE_ONLY,
  SEARCH_SCOPE_NOTE,
  searchFoundText,
  searchNotFoundText,
} from './search-messages';
import { matchFieldLabels } from './search-query';

const INTERNAL = /ring|TS\b|HEVC|mirakc|EPG|series_rules|keeps|eit|slot|セッション|キュー|ジョブ/i;

describe('毎回残すの言葉', () => {
  it('ボタンは名詞か短い語句で、「。」を付けない', () => {
    for (const label of [ALWAYS_KEEP_ON, ALWAYS_KEEP_OFF, ALWAYS_KEEP_BADGE]) {
      expect(label).not.toMatch(/。$/);
    }
    expect(ALWAYS_KEEP_ON).toBe('毎回残す');
    expect(ALWAYS_KEEP_OFF).toBe('毎回残すのをやめる');
  });

  it('案内はですます調で閉じ、「保存」を使わない', () => {
    const sentences = [
      ...Object.values(alwaysKeepMessages),
      ALWAYS_KEEP_LIST_EMPTY,
      ALWAYS_KEEP_LIST_LEAD,
      alwaysKeepStateNote('町中華めぐり'),
    ];
    for (const text of sentences) {
      expect(text).toMatch(/。$/);
      expect(text).not.toMatch(/保存/);
      expect(text).not.toMatch(INTERNAL);
    }
  });

  it('APIのコードを利用者の言葉にする。知らないコードは失敗の文言', () => {
    expect(alwaysKeepMessageFor('no_series')).toBe(alwaysKeepMessages.no_series);
    expect(alwaysKeepMessageFor('bogus')).toBe(alwaysKeepMessages.failed);
    expect(alwaysKeepMessageFor(undefined)).toBe(alwaysKeepMessages.failed);
  });

  it('数の言葉は数と単位を空白で区切る', () => {
    expect(playableCountText(3)).toBe('再生できる番組3本');
  });
});

describe('検索の言葉', () => {
  it('内部の言葉を出さず、案内はですます調', () => {
    for (const text of [
      SEARCH_EMPTY_QUERY,
      searchNotFoundText('ラーメン', false),
      searchNotFoundText('ラーメン', true),
      searchNotFoundText('', true),
      SEARCH_SCOPE_NOTE,
    ]) {
      expect(text).toMatch(/。$/);
      expect(text).not.toMatch(INTERNAL);
    }
    for (const text of [SEARCH_PLAYABLE_ONLY, ...Object.values(matchFieldLabels)]) {
      expect(text).not.toMatch(/。$/);
      expect(text).not.toMatch(INTERNAL);
    }
  });

  it('決まった文言', () => {
    expect(SEARCH_PLAYABLE_ONLY).toBe('再生できるもののみ');
    expect(searchFoundText(12)).toBe('12本の番組が見つかりました');
    expect(searchNotFoundText(' ラーメン ', false)).toBe(
      '「ラーメン」に一致する番組は見つかりませんでした。',
    );
    expect(matchFieldLabels.extended).toBe('詳しい内容に一致');
  });
});
