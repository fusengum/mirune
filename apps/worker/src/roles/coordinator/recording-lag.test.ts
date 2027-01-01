import { describe, expect, it } from 'vitest';
import { LAG_NOTIFY_AFTER_MS, LAG_THRESHOLD_MS, type LagState, stepLag } from './recording-lag';

const MIN = 60_000;
const T0 = Date.parse('2026-12-29T12:00:00+09:00');
const late = LAG_THRESHOLD_MS + 1;

/** 1分ごとに同じ遅れを見せて、状態を進める */
function run(lags: number[], recorder = 'ch_1') {
  let state: LagState | null = null;
  return lags.map((lag, i) => {
    const step = stepLag(state, new Map([[recorder, lag]]), T0 + i * MIN);
    state = step.next;
    return step;
  });
}

describe('全録の書き込みの遅れの判定（stepLag）', () => {
  it('平常の差（チャンクの伸びぶん）は遅れに数えない', () => {
    const steps = run([20_000, 30_000, LAG_THRESHOLD_MS]);
    expect(steps.every((step) => step.lagging.length === 0)).toBe(true);
  });

  it('しきい値を超えた差が2回続いたら遅れている。1回だけなら遅れていない', () => {
    const [first, second] = run([late, late]);
    expect(first?.lagging).toEqual([]);
    expect(second?.lagging).toEqual(['ch_1']);
    expect(second?.started).toEqual(['ch_1']);
    expect(run([late, 20_000, late]).every((step) => step.lagging.length === 0)).toBe(true);
  });

  it('遅れが10分続いたら通知する時間に達する。追いついたら変わり目を返し、数え直す', () => {
    const lags = Array.from({ length: 12 }, () => late);
    const steps = run([...lags, 20_000]);
    // 2回目に遅れと決め、そこから10分（1分ごと）で通知する
    const firstNotify = steps.findIndex((step) => step.notify);
    expect(firstNotify).toBe(1 + LAG_NOTIFY_AFTER_MS / MIN);
    const last = steps.at(-1);
    expect(last?.caughtUp).toEqual(['ch_1']);
    expect(last?.next.since).toBeNull();
    expect(last?.notify).toBe(false);
  });

  it('前回の確認から長く空いたら、続けて遅れた回数を数え直す', () => {
    const first = stepLag(null, new Map([['ch_1', late]]), T0);
    const gap = stepLag(first.next, new Map([['ch_1', late]]), T0 + 30 * MIN);
    expect(gap.lagging).toEqual([]);
  });

  it('遅れの始まりの時刻は、遅れている間は動かない（ほかの局が加わっても）', () => {
    let state: LagState | null = null;
    const at = (i: number, lags: [string, number][]) => {
      const step = stepLag(state, new Map(lags), T0 + i * MIN);
      state = step.next;
      return step;
    };
    at(0, [['ch_1', late]]);
    const started = at(1, [['ch_1', late]]);
    at(2, [
      ['ch_1', late],
      ['ch_2', late],
    ]);
    const both = at(3, [
      ['ch_1', late],
      ['ch_2', late],
    ]);
    expect(both.lagging).toEqual(['ch_1', 'ch_2']);
    expect(both.started).toEqual(['ch_2']);
    expect(both.next.since).toBe(started.next.since);
  });
});
