import { describe, expect, it } from 'vitest';
import { CM_GENRE_CHOICES } from './cm-genres';
import { parseSetting, settingDefinitions } from './settings';
import {
  DEFAULT_TRANSCRIPT_ENABLED,
  DEFAULT_TRANSCRIPT_GENRES,
  isAllTranscriptGenres,
  isTranscriptTarget,
  normalizeTranscriptGenres,
} from './transcript-genres';

/* 文字起こしするジャンルの判定（docs/design/transcript-search.md §7.5）。番組のジャンルは架空のもの */

const NEWS = [{ lv1: 0x0, lv2: 0x0 }];
const DRAMA = [{ lv1: 0x3, lv2: 0x1 }];
const SHOPPING = [{ lv1: 0x2, lv2: 0x4 }];

describe('既定', () => {
  it('オンで、すべてのジャンル。設定の定義にも同じ既定が入っている', () => {
    expect(DEFAULT_TRANSCRIPT_ENABLED).toBe(true);
    expect(settingDefinitions['transcripts.enabled'].default).toBe(true);
    expect([...DEFAULT_TRANSCRIPT_GENRES]).toEqual([...CM_GENRE_CHOICES]);
    expect(settingDefinitions['transcripts.genres'].default).toEqual([...CM_GENRE_CHOICES]);
    expect(isAllTranscriptGenres(DEFAULT_TRANSCRIPT_GENRES)).toBe(true);
    expect(isAllTranscriptGenres([0, 1])).toBe(false);
  });
});

describe('対象の判定', () => {
  it('選んだジャンルの番組のみ。複数のジャンルは1つでも当たれば対象', () => {
    expect(isTranscriptTarget(DRAMA, [3])).toBe(true);
    expect(isTranscriptTarget(NEWS, [3])).toBe(false);
    expect(isTranscriptTarget([...NEWS, ...DRAMA], [3])).toBe(true);
    expect(isTranscriptTarget(DRAMA, [])).toBe(false);
  });

  it('ジャンルのない番組と、選べない大分類（0xC〜0xE）は「その他」', () => {
    expect(isTranscriptTarget([], [15])).toBe(true);
    expect(isTranscriptTarget([], [3])).toBe(false);
    expect(isTranscriptTarget([{ lv1: 0xe, lv2: 0 }], [15])).toBe(true);
    expect(isTranscriptTarget([{ lv1: 0xe, lv2: 0 }], DEFAULT_TRANSCRIPT_GENRES)).toBe(true);
  });

  it('通販の番組は、既定（すべて）でも、選んだジャンルに入っていても対象にしない', () => {
    expect(isTranscriptTarget(SHOPPING, DEFAULT_TRANSCRIPT_GENRES)).toBe(false);
    expect(isTranscriptTarget(SHOPPING, [2])).toBe(false);
    // 同じ大分類（2）でも、通販でなければ対象
    expect(isTranscriptTarget([{ lv1: 0x2, lv2: 0x0 }], [2])).toBe(true);
  });
});

describe('設定の値', () => {
  it('選べない番号と重なりを整える。形の違う値は断る', () => {
    expect(normalizeTranscriptGenres([15, 3, 3, 12, 99, -1])).toEqual([3, 15]);
    expect(parseSetting('transcripts.genres', [3, 15])).toEqual([3, 15]);
    expect(() => parseSetting('transcripts.genres', [12])).toThrow();
    expect(parseSetting('transcripts.enabled', false)).toBe(false);
    expect(() => parseSetting('transcripts.enabled', 'on')).toThrow();
  });
});
