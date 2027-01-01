import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type LiveResult, createLivePoller, fetchLive } from './live-poller';

/* 画面を読み直さずに取り直す仕組み：間隔、隠れたら止める、401で止める、重ねて取らない */

const INTERVAL = 5_000;

/** ページの見え方の代わり */
function fakeVisibility() {
  let visible = true;
  const listeners = new Set<() => void>();
  return {
    isVisible: () => visible,
    subscribeVisibility: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next: boolean) {
      visible = next;
      for (const listener of [...listeners]) listener();
    },
    count: () => listeners.size,
  };
}

function setup(results: (() => Promise<LiveResult<number>>)[] | null = null) {
  const visibility = fakeVisibility();
  let calls = 0;
  const run = vi.fn((): Promise<LiveResult<number>> => {
    const step = results?.[Math.min(calls, results.length - 1)];
    calls += 1;
    return step ? step() : Promise.resolve({ kind: 'ok', data: calls });
  });
  const seen: number[] = [];
  const poller = createLivePoller<number>({
    intervalMs: INTERVAL,
    run,
    onData: (data) => seen.push(data),
    isVisible: visibility.isVisible,
    subscribeVisibility: visibility.subscribeVisibility,
  });
  return { visibility, run, seen, poller };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('createLivePoller', () => {
  it('始めた直後には取りに行かず、間隔ごとに取りに行く', async () => {
    const { poller, run, seen } = setup();
    poller.start();
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(INTERVAL - 1);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(INTERVAL * 2);
    expect(run).toHaveBeenCalledTimes(3);
    expect(seen).toEqual([1, 2, 3]);
    poller.stop();
  });

  it('隠れている間は取りに行かず、戻ったらすぐ1回取りに行って間隔を続ける', async () => {
    const { poller, run, visibility } = setup();
    poller.start();
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(run).toHaveBeenCalledTimes(1);

    visibility.set(false);
    await vi.advanceTimersByTimeAsync(INTERVAL * 6);
    expect(run).toHaveBeenCalledTimes(1);

    visibility.set(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(run).toHaveBeenCalledTimes(3);
    poller.stop();
  });

  it('隠れたとき、取りに行っている最中のものは中断し、結果を使わない', async () => {
    let signal: AbortSignal | undefined;
    let resolve: (value: LiveResult<number>) => void = () => undefined;
    const visibility = fakeVisibility();
    const seen: number[] = [];
    const poller = createLivePoller<number>({
      intervalMs: INTERVAL,
      run: (s) => {
        signal = s;
        return new Promise((r) => {
          resolve = r;
        });
      },
      onData: (data) => seen.push(data),
      isVisible: visibility.isVisible,
      subscribeVisibility: visibility.subscribeVisibility,
    });
    poller.start();
    await vi.advanceTimersByTimeAsync(INTERVAL);
    visibility.set(false);
    expect(signal?.aborted).toBe(true);
    resolve({ kind: 'ok', data: 99 });
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([]);
    poller.stop();
  });

  it('最初から隠れているときは、見えるまで取りに行かない', async () => {
    const { poller, run, visibility } = setup();
    visibility.set(false);
    poller.start();
    await vi.advanceTimersByTimeAsync(INTERVAL * 3);
    expect(run).not.toHaveBeenCalled();
    visibility.set(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    poller.stop();
  });

  it('401が返ったら、それ以降は取りに行かない（見え方が変わっても）', async () => {
    const { poller, run, seen, visibility } = setup([
      () => Promise.resolve({ kind: 'ok', data: 1 }),
      () => Promise.resolve({ kind: 'unauthorized' }),
    ]);
    poller.start();
    await vi.advanceTimersByTimeAsync(INTERVAL * 2);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(INTERVAL * 10);
    expect(run).toHaveBeenCalledTimes(2);
    visibility.set(false);
    visibility.set(true);
    poller.refreshNow();
    await vi.advanceTimersByTimeAsync(INTERVAL * 2);
    expect(run).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([1]);
    poller.stop();
  });

  it('取れなかったとき（エラー、例外）は表示を変えず、次の間隔で取り直す', async () => {
    const { poller, run, seen } = setup([
      () => Promise.resolve({ kind: 'error' }),
      () => Promise.reject(new Error('network')),
      () => Promise.resolve({ kind: 'ok', data: 3 }),
    ]);
    poller.start();
    await vi.advanceTimersByTimeAsync(INTERVAL * 3);
    expect(run).toHaveBeenCalledTimes(3);
    expect(seen).toEqual([3]);
    poller.stop();
  });

  it('3回続けて取れなかったら間隔を倍々に延ばし、取れたら元の間隔に戻す', async () => {
    const results: (() => Promise<LiveResult<number>>)[] = [
      ...Array.from({ length: 5 }, () => () => Promise.resolve({ kind: 'error' as const })),
      () => Promise.resolve({ kind: 'ok', data: 6 }),
    ];
    const { poller, run, seen } = setup(results);
    poller.start();
    // 1〜3回目は元の間隔
    await vi.advanceTimersByTimeAsync(INTERVAL * 3);
    expect(run).toHaveBeenCalledTimes(3);
    // 4回目は2倍、5回目は4倍、6回目は8倍の間隔のあと
    await vi.advanceTimersByTimeAsync(INTERVAL * 2);
    expect(run).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(INTERVAL * 4);
    expect(run).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(INTERVAL * 8 - 1);
    expect(run).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(6);
    expect(seen).toEqual([6]);
    // 取れたあとは元の間隔
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(run).toHaveBeenCalledTimes(7);
    poller.stop();
  });

  it('間隔を延ばすのは1分まで', async () => {
    const { poller, run } = setup([() => Promise.resolve({ kind: 'error' })]);
    poller.start();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const before = run.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run.mock.calls.length - before).toBe(1);
    poller.stop();
  });

  it('前の取り直しが終わっていなければ、重ねて取りに行かない', async () => {
    let resolve: (value: LiveResult<number>) => void = () => undefined;
    const run = vi.fn(
      () =>
        new Promise<LiveResult<number>>((r) => {
          resolve = r;
        }),
    );
    const visibility = fakeVisibility();
    const poller = createLivePoller<number>({
      intervalMs: INTERVAL,
      run,
      onData: () => undefined,
      isVisible: visibility.isVisible,
      subscribeVisibility: visibility.subscribeVisibility,
    });
    poller.start();
    await vi.advanceTimersByTimeAsync(INTERVAL * 3);
    expect(run).toHaveBeenCalledTimes(1);
    resolve({ kind: 'ok', data: 1 });
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(run).toHaveBeenCalledTimes(2);
    poller.stop();
  });

  it('refreshNowは、最中の古い取り直しを捨てて取り直す', async () => {
    const signals: AbortSignal[] = [];
    const visibility = fakeVisibility();
    const seen: number[] = [];
    let n = 0;
    const poller = createLivePoller<number>({
      intervalMs: INTERVAL,
      run: (signal) => {
        signals.push(signal);
        n += 1;
        const mine = n;
        return new Promise((resolve) =>
          setTimeout(() => {
            resolve({ kind: 'ok', data: mine });
          }, 100),
        );
      },
      onData: (data) => seen.push(data),
      isVisible: visibility.isVisible,
      subscribeVisibility: visibility.subscribeVisibility,
    });
    poller.start();
    await vi.advanceTimersByTimeAsync(INTERVAL);
    poller.refreshNow();
    expect(signals[0]?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(seen).toEqual([2]);
    poller.stop();
  });

  it('止めたら、取りに行くのも見え方の購読もやめる', async () => {
    const { poller, run, visibility } = setup();
    poller.start();
    expect(visibility.count()).toBe(1);
    poller.stop();
    expect(visibility.count()).toBe(0);
    await vi.advanceTimersByTimeAsync(INTERVAL * 3);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('fetchLive', () => {
  const abort = new AbortController().signal;
  const reply =
    (status: number, body: unknown): typeof fetch =>
    () =>
      Promise.resolve(new Response(JSON.stringify(body), { status }));

  it('200は読んで返す', async () => {
    const result = await fetchLive(
      '/x',
      (b) => (b as { n: number }).n,
      abort,
      reply(200, { n: 4 }),
    );
    expect(result).toEqual({ kind: 'ok', data: 4 });
  });

  it('401は止める合図、ほかの失敗は取れなかった扱い', async () => {
    const parse = () => 1;
    expect(await fetchLive('/x', parse, abort, reply(401, { error: 'viewer_required' }))).toEqual({
      kind: 'unauthorized',
    });
    expect(await fetchLive('/x', parse, abort, reply(503, {}))).toEqual({ kind: 'error' });
    expect(await fetchLive('/x', () => null, abort, reply(200, {}))).toEqual({ kind: 'error' });
  });
});

describe('createLivePoller の失敗の通知', () => {
  it('取れなかったときと401のときにonFailを呼び、取れれば呼ばない', async () => {
    const visibility = fakeVisibility();
    const results: LiveResult<number>[] = [
      { kind: 'error' },
      { kind: 'ok', data: 1 },
      { kind: 'unauthorized' },
    ];
    let i = 0;
    const fails: string[] = [];
    const poller = createLivePoller<number>({
      intervalMs: INTERVAL,
      run: () => Promise.resolve(results[i++] ?? { kind: 'error' }),
      onData: () => undefined,
      onFail: (kind) => fails.push(kind),
      isVisible: visibility.isVisible,
      subscribeVisibility: visibility.subscribeVisibility,
    });
    poller.start();
    await vi.advanceTimersByTimeAsync(INTERVAL * 3);
    expect(fails).toEqual(['error', 'unauthorized']);
    poller.stop();
  });
});
