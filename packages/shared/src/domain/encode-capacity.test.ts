import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SPEED_FACTOR,
  estimateEncodeCapacity,
  isWithinWindow,
  speedFactorOf,
  windowHours,
} from './encode-capacity';

describe('windowHoursとisWithinWindow', () => {
  it('常時は24時間。日をまたぐ時間帯も数えられる', () => {
    expect(windowHours(null, null)).toBe(24);
    expect(windowHours(1, 7)).toBe(6);
    expect(windowHours(22, 6)).toBe(8);
    expect(windowHours(3, 3)).toBe(24);
  });

  it('時間帯の判定（終了は含まない）', () => {
    expect(isWithinWindow(5, null, null)).toBe(true);
    expect(isWithinWindow(1, 1, 7)).toBe(true);
    expect(isWithinWindow(7, 1, 7)).toBe(false);
    expect(isWithinWindow(23, 22, 6)).toBe(true);
    expect(isWithinWindow(5, 22, 6)).toBe(true);
    expect(isWithinWindow(12, 22, 6)).toBe(false);
  });
});

describe('estimateEncodeCapacity（1日分を処理しきれるか）', () => {
  it('時間帯 × 同時数 × 倍速が1日分以上なら処理できる', () => {
    const capacity = estimateEncodeCapacity({
      contentHoursPerDay: 8 * 24,
      workers: [
        { concurrency: 2, windowStart: null, windowEnd: null, speedFactor: 5, available: true },
      ],
    });
    expect(capacity.capacityHoursPerDay).toBe(240);
    expect(capacity.ok).toBe(true);
    expect(capacity.ratio).toBeCloseTo(1.25);
    expect(capacity.estimated).toBe(false);
  });

  it('深夜だけの時間帯では足りないことがある。実測がなければ目安で計算したと分かる', () => {
    const capacity = estimateEncodeCapacity({
      contentHoursPerDay: 8 * 24,
      workers: [
        { concurrency: 1, windowStart: 1, windowEnd: 7, speedFactor: null, available: true },
      ],
    });
    expect(capacity.capacityHoursPerDay).toBe(6 * DEFAULT_SPEED_FACTOR);
    expect(capacity.ok).toBe(false);
    expect(capacity.estimated).toBe(true);
  });

  it('使えるworkerがなければnoWorker。変換する量が0ならratioはnullでok', () => {
    const none = estimateEncodeCapacity({
      contentHoursPerDay: 24,
      workers: [
        { concurrency: 1, windowStart: null, windowEnd: null, speedFactor: 6, available: false },
      ],
    });
    expect(none.noWorker).toBe(true);
    expect(none.ok).toBe(false);

    const idle = estimateEncodeCapacity({
      contentHoursPerDay: 0,
      workers: [
        { concurrency: 1, windowStart: null, windowEnd: null, speedFactor: 6, available: true },
      ],
    });
    expect(idle.ratio).toBeNull();
    expect(idle.ok).toBe(true);
  });
});

describe('speedFactorOf', () => {
  it('番組の長さの合計 ÷ かかった時間の合計。記録がなければnull', () => {
    expect(speedFactorOf([])).toBeNull();
    expect(
      speedFactorOf([
        { durationMs: 1_488_000, totalSeconds: 226 },
        { durationMs: 1_635_000, totalSeconds: 320 },
      ]),
    ).toBeCloseTo((1488 + 1635) / (226 + 320));
    // 壊れた記録（0）は数えない
    expect(speedFactorOf([{ durationMs: 0, totalSeconds: 10 }])).toBeNull();
  });
});

describe('estimateEncodeCapacityのwindowed', () => {
  const worker = { concurrency: 1, speedFactor: 5, available: true };

  it('24時間より短い時間帯を決めているworkerがあればtrue。常時・使えないworkerは数えない', () => {
    const base = { contentHoursPerDay: 10 };
    expect(
      estimateEncodeCapacity({
        ...base,
        workers: [{ ...worker, windowStart: 1, windowEnd: 7 }],
      }).windowed,
    ).toBe(true);
    expect(
      estimateEncodeCapacity({
        ...base,
        workers: [{ ...worker, windowStart: 22, windowEnd: 6 }],
      }).windowed,
    ).toBe(true);
    expect(
      estimateEncodeCapacity({
        ...base,
        workers: [{ ...worker, windowStart: null, windowEnd: null }],
      }).windowed,
    ).toBe(false);
    expect(
      estimateEncodeCapacity({
        ...base,
        workers: [{ ...worker, windowStart: 0, windowEnd: 24 }],
      }).windowed,
    ).toBe(false);
    expect(
      estimateEncodeCapacity({
        ...base,
        workers: [{ ...worker, windowStart: 1, windowEnd: 7, available: false }],
      }).windowed,
    ).toBe(false);
  });
});
