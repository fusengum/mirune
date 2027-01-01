import { describe, expect, it } from 'vitest';
import { locateByTime } from './locate';

/**
 * ビットレートが変わる記録：前半（0〜600秒）は1秒1000バイト、後半は3000バイト。
 * 線形の推定（平均のビットレート）では、前半は手前、後半は先にずれる。
 */
const SIZE = 600 * 1000 + 600 * 3000;
const DURATION = 1200;
const timeAt = (rel: number): number =>
  rel <= 600 * 1000 ? rel / 1000 : 600 + (rel - 600 * 1000) / 3000;

const probeOf = (calls: number[]) => (rel: number) => {
  calls.push(rel);
  return Promise.resolve(timeAt(rel));
};

describe('locateByTime', () => {
  it('ビットレートが変わる記録でも、補正を重ねて目標の手前6秒以内に着く', async () => {
    for (const target of [60, 300, 700, 900, 1100]) {
      const calls: number[] = [];
      const found = await locateByTime({
        targetSec: target,
        sizeBytes: SIZE,
        durationSec: DURATION,
        probe: probeOf(calls),
      });
      expect(found.actualSec).toBeLessThanOrEqual(target + 0.5);
      expect(found.actualSec).toBeGreaterThan(target - 6);
      expect(found.probes).toBeLessThanOrEqual(4);
      expect(found.rel % 188).toBe(0);
    }
  });

  it('ビットレートが急に変わる境目の真上でも、目標より手前に着く（行き過ぎない）', async () => {
    const found = await locateByTime({
      targetSec: 590,
      sizeBytes: SIZE,
      durationSec: DURATION,
      probe: probeOf([]),
    });
    expect(found.actualSec).toBeLessThanOrEqual(590);
    expect(found.actualSec).toBeGreaterThan(560);
  });

  it('探索の回数の上限はrounds + 1（既定4回）。補正なし（0）なら1回', async () => {
    const calls: number[] = [];
    await locateByTime({
      targetSec: 1000,
      sizeBytes: SIZE,
      durationSec: DURATION,
      probe: probeOf(calls),
      rounds: 0,
    });
    expect(calls).toHaveLength(1);
  });

  it('推定がぴったりなら1回で終わる', async () => {
    const calls: number[] = [];
    const found = await locateByTime({
      targetSec: 30,
      sizeBytes: 1200 * 1000,
      durationSec: 1200,
      probe: (rel) => {
        calls.push(rel);
        return Promise.resolve(rel / 1000);
      },
    });
    expect(found.probes).toBe(1);
    expect(found.actualSec).toBeCloseTo(29, 0);
  });

  it('PTSが読めなければ推定のまま返す', async () => {
    const found = await locateByTime({
      targetSec: 600,
      sizeBytes: SIZE,
      durationSec: DURATION,
      probe: () => Promise.resolve(null),
    });
    expect(found.probes).toBe(1);
    expect(found.rel).toBeGreaterThan(0);
  });

  it('先頭付近（目標が1秒以下）は0から', async () => {
    const found = await locateByTime({
      targetSec: 0.5,
      sizeBytes: SIZE,
      durationSec: DURATION,
      probe: (rel) => Promise.resolve(timeAt(rel)),
    });
    expect(found.rel).toBe(0);
  });

  it('記録の終端を超えない', async () => {
    const found = await locateByTime({
      targetSec: 5000,
      sizeBytes: SIZE,
      durationSec: DURATION,
      probe: (rel) => Promise.resolve(timeAt(rel)),
    });
    expect(found.rel).toBeLessThan(SIZE);
  });
});
