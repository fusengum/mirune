import { describe, expect, it } from 'vitest';
import { estimateOverwriteAtMs, liveOverwriteAtMs, observeRingSpanMs } from './ring-span';

const H = 3_600_000;

describe('リングの上書きの見込み', () => {
  it('測った保持の幅があればそれ、なければring_daysの固定で、記録の頭が上書きされる時刻を出す', () => {
    const start = 1_000_000_000_000;
    expect(estimateOverwriteAtMs({ recordStartMs: start, observedSpanMs: null, ringDays: 1 })).toBe(
      start + 24 * H,
    );
    // 実測：ビットレートの高い局は、ring_days=1.0でも約21.75時間で消える
    expect(
      estimateOverwriteAtMs({ recordStartMs: start, observedSpanMs: 21.75 * H, ringDays: 1 }),
    ).toBe(start + 21.75 * H);
  });

  it('消えた記録の終わりからの経過で保持の幅を測る。最も新しいものを使い、範囲の外は捨てる', () => {
    const now = 2_000_000_000_000;
    expect(observeRingSpanMs([now - 22 * H, now - 23 * H], now, 1)).toBe(22 * H);
    // 停止の間に消えた（長すぎる）、消えたばかり（短すぎる）は測らない
    expect(observeRingSpanMs([now - 200 * H, now - 1 * H], now, 1)).toBeNull();
    expect(observeRingSpanMs([], now, 1)).toBeNull();
  });

  it('今のリングの先頭（いちばん古い記録）から、保持の幅を今の値で見積もる。いちばん古い記録自身は見積もらない', () => {
    const now = 2_000_000_000_000;
    const oldest = now - 22 * H;
    const start = now - 10 * H;
    expect(liveOverwriteAtMs({ recordStartMs: start, oldestStartMs: oldest, nowMs: now })).toBe(
      start + 22 * H,
    );
    expect(
      liveOverwriteAtMs({ recordStartMs: oldest, oldestStartMs: oldest, nowMs: now }),
    ).toBeNull();
    expect(liveOverwriteAtMs({ recordStartMs: start, oldestStartMs: null, nowMs: now })).toBeNull();
  });
});
