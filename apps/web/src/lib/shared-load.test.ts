import { afterEach, describe, expect, it, vi } from 'vitest';
import { sharedLoad } from './shared-load';

afterEach(() => {
  vi.useRealTimers();
});

describe('sharedLoad', () => {
  it('期間内は同じ結果を使い、期間が過ぎたら読み直す', async () => {
    vi.useFakeTimers();
    const key = {};
    let n = 0;
    const get = sharedLoad(() => Promise.resolve(++n), 10_000);
    expect(await get(key)).toBe(1);
    vi.advanceTimersByTime(9_999);
    expect(await get(key)).toBe(1);
    vi.advanceTimersByTime(1);
    expect(await get(key)).toBe(2);
  });

  it('同時の呼び出しは1つの読み込みを待つ。相手が違えば別に読む', async () => {
    const load = vi.fn((key: { name: string }) => Promise.resolve(key.name));
    const get = sharedLoad(load, 10_000);
    const a = { name: 'a' };
    const [x, y, z] = await Promise.all([get(a), get(a), get({ name: 'b' })]);
    expect([x, y, z]).toEqual(['a', 'a', 'b']);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('失敗は残さず、次の呼び出しで読み直す', async () => {
    const key = {};
    const load = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('失敗'))
      .mockResolvedValueOnce('ok');
    const get = sharedLoad(load, 10_000);
    await expect(get(key)).rejects.toThrow('失敗');
    expect(await get(key)).toBe('ok');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('clearのあとは読み直す', async () => {
    const key = {};
    let n = 0;
    const get = sharedLoad(() => Promise.resolve(++n), 10_000);
    expect(await get(key)).toBe(1);
    get.clear(key);
    expect(await get(key)).toBe(2);
  });
});
