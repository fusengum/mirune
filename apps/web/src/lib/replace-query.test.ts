import { afterEach, describe, expect, it, vi } from 'vitest';
import { replaceQuery } from './replace-query';

describe('replaceQuery', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('差し替えられた window.history.replaceState を通さず、History の本物を呼ぶ', () => {
    const native = vi.fn();
    const patched = vi.fn();
    const state = { __NA: true };
    class FakeHistory {
      state = state;
    }
    (FakeHistory.prototype as unknown as { replaceState: unknown }).replaceState = native;
    const history = new FakeHistory() as FakeHistory & { replaceState: unknown };
    // Next.jsが入れる差し替え（インスタンスの上書き）
    history.replaceState = patched;
    vi.stubGlobal('History', FakeHistory);
    vi.stubGlobal('window', { history });

    replaceQuery('?logo=7');

    expect(patched).not.toHaveBeenCalled();
    expect(native).toHaveBeenCalledOnce();
    expect(native.mock.contexts[0]).toBe(history);
    expect(native).toHaveBeenCalledWith(state, '', '?logo=7');
  });
});
