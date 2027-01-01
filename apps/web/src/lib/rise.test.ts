import { describe, expect, it } from 'vitest';
import { RISE_STAGGER_LIMIT, riseStyle } from './rise';

const indexOf = (n: number) => (riseStyle(n) as Record<string, number>)['--rise-i'];

describe('riseStyle', () => {
  it('番号をそのまま渡す', () => {
    expect(indexOf(0)).toBe(0);
    expect(indexOf(3)).toBe(3);
  });
  it('上限より後ろは同じ番号にする（以降は同時に現れる）', () => {
    expect(indexOf(RISE_STAGGER_LIMIT)).toBe(RISE_STAGGER_LIMIT);
    expect(indexOf(11)).toBe(RISE_STAGGER_LIMIT);
    expect(indexOf(500)).toBe(RISE_STAGGER_LIMIT);
  });
  it('負・小数・限りのない数は安全な値にする', () => {
    expect(indexOf(-2)).toBe(0);
    expect(indexOf(2.7)).toBe(2);
    expect(indexOf(Number.NaN)).toBe(0);
    expect(indexOf(Number.POSITIVE_INFINITY)).toBe(0);
  });
});
