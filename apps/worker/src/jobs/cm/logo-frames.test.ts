import { describe, expect, it } from 'vitest';
import { frameFileName, framePosition } from './logo-frames';

describe('場面の位置（framePosition）', () => {
  it('最初は録画の40 %、「別の場面にする」で前半と後半を行き来する', () => {
    expect(framePosition(0)).toBe(0.4);
    expect(framePosition(1)).toBe(0.25);
    expect(framePosition(2)).toBe(0.55);
    expect(framePosition(3)).toBe(0.7);
  });

  it('どの回も番組の頭と終わり（15 %より前、85 %より後）を避け、続く回で同じ位置にならない', () => {
    const positions = Array.from({ length: 101 }, (_, round) => framePosition(round));
    for (const position of positions) {
      expect(position).toBeGreaterThanOrEqual(0.15);
      expect(position).toBeLessThanOrEqual(0.85);
    }
    for (let i = 1; i < positions.length; i += 1) {
      expect(Math.abs((positions[i] ?? 0) - (positions[i - 1] ?? 0))).toBeGreaterThan(0.05);
    }
  });

  it('回ごとに別の名前（画像を配るときの名前の形に合う）', () => {
    expect(frameFileName(0)).toBe('frame-r0-00.jpg');
    expect(frameFileName(12)).toBe('frame-r12-00.jpg');
  });
});
