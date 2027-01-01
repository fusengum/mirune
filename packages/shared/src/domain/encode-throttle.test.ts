import { describe, expect, it } from 'vitest';
import { effectiveConcurrency, parseTranscodeCount } from './encode-throttle';
import { jstHourOf } from './jst';

describe('effectiveConcurrency（視聴中は変換の同時数を減らす）', () => {
  it('視聴がなければ設定のまま', () => {
    expect(effectiveConcurrency(2, 0)).toBe(2);
    expect(effectiveConcurrency(4, 0)).toBe(4);
  });

  it('視聴の本数だけ減らし、最少は1', () => {
    expect(effectiveConcurrency(2, 1)).toBe(1);
    expect(effectiveConcurrency(2, 2)).toBe(1);
    expect(effectiveConcurrency(4, 1)).toBe(3);
    expect(effectiveConcurrency(4, 3)).toBe(1);
    expect(effectiveConcurrency(4, 9)).toBe(1);
  });

  it('同時数が1のときは減らない（0にはしない）', () => {
    expect(effectiveConcurrency(1, 1)).toBe(1);
    expect(effectiveConcurrency(1, 2)).toBe(1);
  });

  it('壊れた値でも設定を超えない', () => {
    expect(effectiveConcurrency(2, -3)).toBe(2);
    expect(effectiveConcurrency(2, 1.9)).toBe(1);
  });
});

describe('parseTranscodeCount', () => {
  it('正の整数のみ読み、なければ0', () => {
    expect(parseTranscodeCount('2')).toBe(2);
    expect(parseTranscodeCount(null)).toBe(0);
    expect(parseTranscodeCount(undefined)).toBe(0);
    expect(parseTranscodeCount('')).toBe(0);
    expect(parseTranscodeCount('abc')).toBe(0);
    expect(parseTranscodeCount('-1')).toBe(0);
    expect(parseTranscodeCount('1.5')).toBe(0);
    expect(parseTranscodeCount('100000')).toBe(0);
  });
});

describe('jstHourOf', () => {
  it('UTCの時刻を日本時間の時にする（日付をまたぐ）', () => {
    expect(jstHourOf(new Date('2026-11-08T14:59:59Z'))).toBe(23);
    expect(jstHourOf(new Date('2026-11-08T15:00:00Z'))).toBe(0);
    expect(jstHourOf(new Date('2026-11-08T16:30:00Z'))).toBe(1);
    expect(jstHourOf(new Date('2026-11-08T00:00:00Z'))).toBe(9);
  });
});
