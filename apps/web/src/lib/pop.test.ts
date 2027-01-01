import { describe, expect, it } from 'vitest';
import { POP_WINDOW_MS, popArmed } from './pop';

describe('popArmed', () => {
  it('押していなければ弾ませない', () => {
    expect(popArmed(null, 1000)).toBe(false);
  });
  it('押した直後は弾ませる', () => {
    expect(popArmed(1000, 1000)).toBe(true);
    expect(popArmed(1000, 1000 + POP_WINDOW_MS)).toBe(true);
  });
  it('時間がたってから現れた印（自動の更新など）は弾ませない', () => {
    expect(popArmed(1000, 1000 + POP_WINDOW_MS + 1)).toBe(false);
  });
  it('時計が戻っても弾ませない', () => {
    expect(popArmed(1000, 999)).toBe(false);
  });
});
