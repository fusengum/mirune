import { describe, expect, it } from 'vitest';
import { parseSetting, settingDefinitions } from './settings';
import {
  DEFAULT_TELOP_ENABLED,
  DEFAULT_TELOP_GENRES,
  isTelopTarget,
  normalizeTelopGenres,
} from './telop-genres';

/* テロップを読み取るジャンルの判定（docs/design/transcript-search.md §8.6）。番組のジャンルは架空のもの */

const INFO = [{ lv1: 0x2, lv2: 0x0 }];
const VARIETY = [{ lv1: 0x5, lv2: 0x0 }];
const DRAMA = [{ lv1: 0x3, lv2: 0x1 }];
const SHOPPING = [{ lv1: 0x2, lv2: 0x4 }];

describe('既定', () => {
  it('オンで、情報・ワイドショー、バラエティ、ドキュメンタリー・教養。設定の定義にも同じ既定が入っている', () => {
    expect(DEFAULT_TELOP_ENABLED).toBe(true);
    expect([...DEFAULT_TELOP_GENRES]).toEqual([2, 5, 8]);
    expect(settingDefinitions['telops.enabled'].default).toBe(true);
    expect(settingDefinitions['telops.genres'].default).toEqual([2, 5, 8]);
  });
});

describe('対象の判定', () => {
  it('既定のジャンルの番組のみ。ドラマは対象外', () => {
    expect(isTelopTarget(INFO, DEFAULT_TELOP_GENRES)).toBe(true);
    expect(isTelopTarget(VARIETY, DEFAULT_TELOP_GENRES)).toBe(true);
    expect(isTelopTarget(DRAMA, DEFAULT_TELOP_GENRES)).toBe(false);
    expect(isTelopTarget([...DRAMA, ...VARIETY], DEFAULT_TELOP_GENRES)).toBe(true);
    expect(isTelopTarget(INFO, [])).toBe(false);
  });

  it('通販の番組は、同じ大分類（情報・ワイドショー）を選んでいても対象にしない', () => {
    expect(isTelopTarget(SHOPPING, DEFAULT_TELOP_GENRES)).toBe(false);
    expect(isTelopTarget(SHOPPING, [2])).toBe(false);
  });
});

describe('設定の値', () => {
  it('選べない番号と重なりを整える。形の違う値は断る', () => {
    expect(normalizeTelopGenres([8, 2, 2, 12, 99, -1])).toEqual([2, 8]);
    expect(parseSetting('telops.genres', [2, 8])).toEqual([2, 8]);
    expect(() => parseSetting('telops.genres', [12])).toThrow();
    expect(parseSetting('telops.enabled', false)).toBe(false);
    expect(() => parseSetting('telops.enabled', 'on')).toThrow();
  });
});
