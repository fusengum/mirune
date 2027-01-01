import { describe, expect, it } from 'vitest';
import { shouldTickCm, stepPending } from './player-position';
import { PENDING_STALL_MS } from './player-types';

const availability = (availableSec: number, complete?: boolean) => ({
  totalSec: 600,
  availableSec,
  ...(complete === undefined ? {} : { complete }),
});

describe('stepPending', () => {
  it('伸びていれば覚えを更新し、先の位置はまだ待つ', () => {
    const { growth, decision } = stepPending(
      300,
      availability(120),
      { availableSec: 100, at: 0 },
      5_000,
    );
    expect(growth).toEqual({ availableSec: 120, at: 5_000 });
    expect(decision.kind).toBe('pending');
  });

  it('伸びなければ覚えはそのまま', () => {
    const before = { availableSec: 100, at: 1_000 };
    expect(stepPending(300, availability(100), before, 2_000).growth).toBe(before);
  });

  it('伸びが止まって久しければ、作り終わったとみなして、できた分の端へ移動する', () => {
    const { decision } = stepPending(
      300,
      availability(100),
      { availableSec: 100, at: 0 },
      PENDING_STALL_MS + 1,
    );
    expect(decision).toEqual({ kind: 'now', to: 99 });
  });

  it('プレイリストが閉じたと分かっていれば、止まりを待たずに移動する', () => {
    const { decision } = stepPending(300, availability(100, true), { availableSec: 100, at: 0 }, 1);
    expect(decision.kind).toBe('now');
  });

  it('できている位置ならすぐ移動する', () => {
    const { decision } = stepPending(50, availability(100), { availableSec: 100, at: 0 }, 10);
    expect(decision).toEqual({ kind: 'now', to: 50 });
  });
});

describe('shouldTickCm', () => {
  const base = {
    pendingBefore: null,
    pendingNow: null,
    seeking: false,
    paused: false,
    currentTime: 10,
  };

  it('再生が進んでいるときだけ見る', () => {
    expect(shouldTickCm(base)).toBe(true);
    expect(shouldTickCm({ ...base, paused: true })).toBe(false);
    expect(shouldTickCm({ ...base, seeking: true })).toBe(false);
    expect(shouldTickCm({ ...base, currentTime: Number.NaN })).toBe(false);
  });

  it('保留中、見直しで移動した直後は見ない', () => {
    expect(shouldTickCm({ ...base, pendingBefore: 30 })).toBe(false);
    expect(shouldTickCm({ ...base, pendingNow: 30 })).toBe(false);
  });
});
