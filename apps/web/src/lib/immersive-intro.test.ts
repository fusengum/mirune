import { describe, expect, it } from 'vitest';
import { introSkippedOn } from './immersive-intro';

describe('始まりの演出を出さない画面', () => {
  it('初期設定の画面では出さない', () => {
    expect(introSkippedOn('/setup')).toBe(true);
    expect(introSkippedOn('/setup/tuners')).toBe(true);
  });

  it('ほかの画面では出す', () => {
    expect(introSkippedOn('/')).toBe(false);
    expect(introSkippedOn('/viewers')).toBe(false);
    expect(introSkippedOn('/setupx')).toBe(false);
  });
});
