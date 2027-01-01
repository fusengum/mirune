import { describe, expect, it } from 'vitest';
import {
  CONVERTED_GB_PER_HOUR,
  NON_VIDEO_GB_PER_HOUR,
  convertedGbPerHour,
  countKeepHours,
  estimateCapacity,
  measuredConvertedRate,
  ringBytesOf,
} from './capacity-estimate';

const ALL = 16_777_215;

describe('countKeepHours', () => {
  it('24ビットの立っている数', () => {
    expect(countKeepHours(ALL)).toBe(24);
    expect(countKeepHours(0)).toBe(0);
    // 2〜5時台
    expect(countKeepHours(0b111100)).toBe(4);
  });
});

describe('estimateCapacity（残す時間帯の見積もり）', () => {
  it('全録する局の時間帯の合計と、DR（放送画質）・変換済みの容量を出す', () => {
    const estimate = estimateCapacity([
      {
        timeshiftEnabled: true,
        keepHoursMask: ALL,
        ringDays: 2,
        retentionDays: 14,
        quality: 'standard',
      },
      {
        timeshiftEnabled: true,
        keepHoursMask: 0b111100,
        ringDays: 2,
        retentionDays: 14,
        quality: 'long',
        measuredGbPerHour: 6,
      },
      {
        timeshiftEnabled: false,
        keepHoursMask: ALL,
        ringDays: 2,
        retentionDays: 14,
        quality: 'high',
      },
    ]);
    expect(estimate.channels).toBe(2);
    expect(estimate.keepHoursPerDay).toBe(28);
    // 1局目2日 × 24 × 7.5 GB、2局目は実測6 GB/時
    expect(estimate.ringBytes).toBeCloseTo((2 * 24 * 7.5 + 2 * 24 * 6) * 1e9, -6);
    // 標準24時間 × 2.64 GB × 14日 + 長時間4時間 × 2.09 GB × 14日
    expect(estimate.convertedBytes).toBeCloseTo(
      (24 * CONVERTED_GB_PER_HOUR.standard * 14 + 4 * CONVERTED_GB_PER_HOUR.long * 14) * 1e9,
      -6,
    );
  });

  it('時間帯を絞ってもDR（放送画質）の容量は変わらない', () => {
    const base = {
      timeshiftEnabled: true,
      ringDays: 2,
      retentionDays: 14,
      quality: 'standard' as const,
    };
    const all = estimateCapacity([{ ...base, keepHoursMask: ALL }]);
    const few = estimateCapacity([{ ...base, keepHoursMask: 0b1 }]);
    expect(few.ringBytes).toBe(all.ringBytes);
    expect(few.convertedBytes).toBeLessThan(all.convertedBytes);
  });

  it('変換済みの既定値は実測に合う：映像以外1.24 GB/時を含み、標準は2.3〜3.1 GB/時の中', () => {
    expect(NON_VIDEO_GB_PER_HOUR).toBe(1.24);
    expect(CONVERTED_GB_PER_HOUR.standard).toBeGreaterThanOrEqual(2.3);
    expect(CONVERTED_GB_PER_HOUR.standard).toBeLessThanOrEqual(3.1);
    expect(CONVERTED_GB_PER_HOUR.high).toBeGreaterThan(CONVERTED_GB_PER_HOUR.standard);
    expect(CONVERTED_GB_PER_HOUR.long).toBeLessThan(CONVERTED_GB_PER_HOUR.standard);
    // 映像が0でも映像以外の分は残る
    expect(CONVERTED_GB_PER_HOUR.long).toBeGreaterThan(NON_VIDEO_GB_PER_HOUR);
  });

  it('実測があればそれを使い、見積もりにも効く', () => {
    expect(convertedGbPerHour('standard', { standard: 2.5 })).toBe(2.5);
    expect(convertedGbPerHour('standard', { long: 2 })).toBe(CONVERTED_GB_PER_HOUR.standard);
    expect(convertedGbPerHour('standard', null)).toBe(CONVERTED_GB_PER_HOUR.standard);
    const base = {
      timeshiftEnabled: true,
      keepHoursMask: 0b1,
      ringDays: 2,
      retentionDays: 1,
      quality: 'standard' as const,
    };
    expect(
      estimateCapacity([{ ...base, measuredConverted: { standard: 2.5 } }]).convertedBytes,
    ).toBeCloseTo(2.5e9, -6);
  });

  it('DR（放送画質）のまま残すときは、残す番組をDRの大きさで数える（地デジ8局・14日で約20.2 TB）', () => {
    const gr = {
      timeshiftEnabled: true,
      keepHoursMask: ALL,
      ringDays: 2,
      retentionDays: 14,
      quality: 'standard' as const,
      measuredConverted: { standard: 2.5 },
    };
    const dr = estimateCapacity(
      Array.from({ length: 8 }, () => gr),
      'dr',
    );
    expect(dr.convertedBytes).toBeCloseTo(8 * 24 * 7.5 * 14 * 1e9, -6);
    // 全録の領域は方式によらない
    expect(dr.ringBytes).toBe(estimateCapacity([gr]).ringBytes * 8);
    // BSは目安8.5 GB/時、局ごとの実測があればそれを使う
    const one = { ...gr, keepHoursMask: 0b1, retentionDays: 1 };
    expect(estimateCapacity([{ ...one, type: 'BS' }], 'dr').convertedBytes).toBeCloseTo(8.5e9, -6);
    expect(
      estimateCapacity([{ ...one, type: 'BS', measuredGbPerHour: 9 }], 'dr').convertedBytes,
    ).toBeCloseTo(9e9, -6);
  });

  it('measuredConvertedRateは合計 ÷ 合計。1時間に満たなければnull', () => {
    expect(measuredConvertedRate([])).toBeNull();
    expect(measuredConvertedRate([{ sizeBytes: 1e9, durationMs: 1_800_000 }])).toBeNull();
    // 1,005,490,740 B / 1488.2秒 と1,221,740,560 B / 1635.2秒
    expect(
      measuredConvertedRate(
        [
          { sizeBytes: 1_005_490_740, durationMs: 1_488_200 },
          { sizeBytes: 1_221_740_560, durationMs: 1_635_200 },
          { sizeBytes: 1_000_000_000, durationMs: 1_500_000 },
        ],
        1,
      ),
    ).toBeCloseTo(2.52, 1);
  });

  it('ringBytesOfは実測がなければ7.5 GB/時で換算する', () => {
    expect(ringBytesOf(2, null)).toBeCloseTo(360e9, -6);
    expect(ringBytesOf(1, 6)).toBeCloseTo(144e9, -6);
  });
});
