import { afterEach, describe, expect, it, vi } from 'vitest';
import { HLS_DEBUG_KEY, readDebugFlag } from './player-storage';

function stubStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, value);
      },
    },
  });
  return data;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('hls.jsのログの指定', () => {
  it('保存先が使えなくても例外にしない', () => {
    vi.stubGlobal('window', {
      get localStorage(): never {
        throw new Error('denied');
      },
    });
    expect(readDebugFlag()).toBe(false);
  });

  it('1のときだけ出す', () => {
    stubStorage({ [HLS_DEBUG_KEY]: '1' });
    expect(readDebugFlag()).toBe(true);
    stubStorage({ [HLS_DEBUG_KEY]: '0' });
    expect(readDebugFlag()).toBe(false);
  });
});
