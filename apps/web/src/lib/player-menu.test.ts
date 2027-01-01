import { describe, expect, it } from 'vitest';
import { menuShift } from './player-menu';

const frame = { left: 10, right: 810 };

describe('menuShift', () => {
  it('枠の中に収まっていれば、ずらさない', () => {
    expect(menuShift({ left: 100, right: 300 }, frame)).toBe(0);
  });

  it('左にはみ出すときは、枠の左の端から8pxの所まで右へずらす', () => {
    expect(menuShift({ left: -29, right: 231 }, frame)).toBe(47);
  });

  it('右にはみ出すときは、左へずらす', () => {
    expect(menuShift({ left: 700, right: 900 }, frame)).toBe(-98);
  });

  it('枠より広い一覧は、左の端にそろえる', () => {
    expect(menuShift({ left: 200, right: 1100 }, frame)).toBe(-182);
  });
});
