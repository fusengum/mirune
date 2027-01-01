import { describe, expect, it } from 'vitest';
import { componentNeedsUpdate } from './component';

const c = (hash: string, version = '0.12.0') => ({ hash, version });

describe('componentNeedsUpdate', () => {
  it('指紋が違えば必要、同じなら不要', () => {
    expect(componentNeedsUpdate(c('a'), c('b'))).toBe(true);
    expect(componentNeedsUpdate(c('a'), c('a'))).toBe(false);
  });
  it('指紋が分からなければ不要', () => {
    expect(componentNeedsUpdate(c(''), c('b'))).toBe(false);
    expect(componentNeedsUpdate(c('a'), c(''))).toBe(false);
  });
  it('置いてある側が本体より新しければ不要', () => {
    expect(componentNeedsUpdate(c('a', '0.13.0'), c('b', '0.12.0'))).toBe(false);
    expect(componentNeedsUpdate(c('a', '0.11.0'), c('b', '0.12.0'))).toBe(true);
    // -dev+…は元のバージョンとして比べる
    expect(componentNeedsUpdate(c('a', '0.12.0-dev+abc'), c('b', '0.12.0'))).toBe(true);
  });
});
