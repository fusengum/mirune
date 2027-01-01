import { describe, expect, it } from 'vitest';
import { SAME_BROADCAST_WINDOW_MS, matchBroadcast } from './program-match';

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 10, 10, 10, 0);
const row = (id: number, startMs: number, durationMs = HOUR) => ({
  id,
  startAt: new Date(startMs),
  endAt: new Date(startMs + durationMs),
});
const at = (ms: number) => new Date(ms);

describe('matchBroadcast', () => {
  it('開始が同じなら同じ放送', () => {
    const a = row(1, T0);
    expect(matchBroadcast([a], at(T0), { now: at(T0 - HOUR), allowUnfinished: true })).toBe(a);
  });

  it('延長や開始の確定で24時間未満ずれても同じ放送（終わった行にも当たる）', () => {
    const a = row(1, T0);
    const now = at(T0 + 10 * HOUR);
    expect(matchBroadcast([a], at(T0 + 30 * 60_000), { now, allowUnfinished: false })).toBe(a);
    expect(matchBroadcast([a], at(T0 - 23 * HOUR), { now, allowUnfinished: false })).toBe(a);
  });

  it('使い回し：終わった行と24時間以上離れていれば別の番組', () => {
    const a = row(1, T0);
    const now = at(T0 + 3 * 24 * HOUR);
    expect(
      matchBroadcast([a], at(T0 + SAME_BROADCAST_WINDOW_MS), { now, allowUnfinished: true }),
    ).toBeNull();
    expect(matchBroadcast([a], at(T0 + 5 * 24 * HOUR), { now, allowUnfinished: true })).toBeNull();
  });

  it('24時間ちょうどは別の番組', () => {
    const a = row(1, T0);
    const now = at(T0 + 3 * 24 * HOUR);
    expect(
      matchBroadcast([a], at(T0 - SAME_BROADCAST_WINDOW_MS), { now, allowUnfinished: false }),
    ).toBeNull();
  });

  it('24時間以上の移動：取り込みに限り、まだ終わっていない行に当てる', () => {
    const a = row(1, T0 + 2 * 24 * HOUR);
    const now = at(T0);
    const moved = at(T0 + 5 * 24 * HOUR);
    expect(matchBroadcast([a], moved, { now, allowUnfinished: true })).toBe(a);
    expect(matchBroadcast([a], moved, { now, allowUnfinished: false })).toBeNull();
  });

  it('終わった行は決まりの2に当たらない', () => {
    const a = row(1, T0);
    expect(
      matchBroadcast([a], at(T0 + 4 * 24 * HOUR), {
        now: at(T0 + 2 * HOUR),
        allowUnfinished: true,
      }),
    ).toBeNull();
  });

  it('候補が複数なら最も近い行。同じ近さなら先の行', () => {
    const a = row(1, T0);
    const b = row(2, T0 + 12 * HOUR);
    const now = at(T0 + 100 * HOUR);
    expect(matchBroadcast([a, b], at(T0 + 10 * HOUR), { now, allowUnfinished: false })).toBe(b);
    expect(matchBroadcast([a, b], at(T0 + 6 * HOUR), { now, allowUnfinished: false })).toBe(a);
  });

  it('古い記録は先の番組に当てない（決まりの2を使わない）', () => {
    const next = row(2, T0 + 3 * 24 * HOUR);
    expect(
      matchBroadcast([next], at(T0), { now: at(T0 + HOUR), allowUnfinished: false }),
    ).toBeNull();
  });

  it('候補がなければnull', () => {
    expect(matchBroadcast([], at(T0), { now: at(T0), allowUnfinished: true })).toBeNull();
  });
});
