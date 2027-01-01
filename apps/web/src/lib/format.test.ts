import { describe, expect, it } from 'vitest';
import {
  formatClock,
  formatDuration,
  formatExpiry,
  formatStart,
  programMeta,
  qualityLabel,
} from './format';

describe('formatStart / formatClock', () => {
  it('日本時間で出す（UTCの12:00は21:00）', () => {
    const date = new Date('2026-11-05T12:00:00Z');
    expect(formatStart(date)).toBe('11/5（木）21:00');
    expect(formatClock(date)).toBe('21:00');
  });

  it('日付をまたぐ', () => {
    expect(formatStart(new Date('2026-11-05T15:30:00Z'))).toBe('11/6（金）00:30');
  });
});

describe('formatDuration', () => {
  it.each([
    [60 * 60_000, '1時間'],
    [54 * 60_000, '54分'],
    [114 * 60_000, '1時間54分'],
    [120 * 60_000, '2時間'],
    [20_000, '1分'],
  ])('%i ms → %s', (ms, expected) => {
    expect(formatDuration(ms)).toBe(expected);
  });
});

describe('formatExpiry', () => {
  const now = new Date('2026-11-07T00:00:00Z');
  it('残した番組は消えない', () => {
    expect(formatExpiry(new Date('2026-11-08T00:00:00Z'), true, now)).toBe(
      '残しているため\u200b削除されません',
    );
  });
  it('日数は切り上げて出す。1日を切れば1日以内', () => {
    expect(formatExpiry(new Date('2026-11-20T00:00:00Z'), false, now)).toBe('あと13日で削除');
    expect(formatExpiry(new Date('2026-11-19T12:00:00Z'), false, now)).toBe('あと13日で削除');
    expect(formatExpiry(new Date('2026-11-07T12:00:00Z'), false, now)).toBe('1日以内に削除');
  });
  it('期限が過ぎていれば、まもなく削除', () => {
    expect(formatExpiry(new Date('2026-11-06T00:00:00Z'), false, now)).toBe('まもなく削除');
  });
  it('期限がなければ出さない', () => {
    expect(formatExpiry(null, false, now)).toBeNull();
  });
});

describe('programMeta', () => {
  const startAt = new Date('2026-11-05T12:00:00Z');
  it('日時（長さ）局名を並べる。長さが分からなければ省く', () => {
    expect(programMeta({ startAt, durationMs: 3_600_000, channelName: 'テレ東' })).toBe(
      '11/5（木）21:00（1時間）\u3000テレ東',
    );
    expect(programMeta({ startAt, durationMs: null, channelName: 'テレ東' })).toBe(
      '11/5（木）21:00\u3000テレ東',
    );
  });
});

describe('qualityLabel', () => {
  it('利用者の言葉にする', () => {
    expect(qualityLabel('high')).toBe('高画質');
    expect(qualityLabel('standard')).toBe('標準');
    expect(qualityLabel('long')).toBe('長時間');
    expect(qualityLabel(null)).toBeNull();
    expect(qualityLabel('other')).toBeNull();
  });
});
