import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { GPU_ALERT_REPEAT_MS, type GpuAlert } from '@mirune/shared/domain';
import type { GpuProbeResult } from '../adapters/gpu';
import { GpuGuard, type GpuGuardStore } from './guard';
import { createRedisGpuStore, parseRestarts, type GpuRedis } from './index';

const NOW = Date.UTC(2026, 10, 11, 3, 0, 0);
const MIN = 60_000;

function memoryStore(initial: number[] = []) {
  const state = { restarts: [...initial], alerts: [] as GpuAlert[], fail: false };
  const store: GpuGuardStore = {
    loadRestarts: () =>
      state.fail ? Promise.reject(new Error('redis down')) : Promise.resolve([...state.restarts]),
    saveRestarts: (history) => {
      if (state.fail) return Promise.reject(new Error('redis down'));
      state.restarts = [...history];
      return Promise.resolve();
    },
    pushAlert: (alert) => {
      state.alerts.push(alert);
      return Promise.resolve();
    },
  };
  return { state, store };
}

function makeGuard(
  over: {
    restarts?: number[];
    probe?: () => Promise<GpuProbeResult>;
    now?: () => number;
  } = {},
) {
  const { state, store } = memoryStore(over.restarts);
  const requestRestart = vi.fn();
  const clock = { now: NOW };
  const guard = new GpuGuard({
    workerName: 'recording-server',
    store,
    requestRestart,
    log: pino({ level: 'silent' }),
    now: over.now ?? (() => clock.now),
    ...(over.probe === undefined ? {} : { probe: over.probe }),
  });
  return { guard, state, requestRestart, clock };
}

describe('GpuGuard.reportLost', () => {
  it('履歴がなければ、履歴を書いてから再起動を頼む', async () => {
    const { guard, state, requestRestart } = makeGuard();
    expect(await guard.reportLost('convert', 'cuInit error')).toBe('restart');
    expect(state.restarts).toEqual([NOW]);
    expect(requestRestart).toHaveBeenCalledTimes(1);
    expect(guard.state).toBe('recovering');
    expect(state.alerts).toEqual([]);
  });

  it('立て直しの最中の知らせは受け流す（複数の変換が同時に失敗しても1回だけ）', async () => {
    const { guard, state, requestRestart } = makeGuard();
    const results = await Promise.all([
      guard.reportLost('convert', 'a'),
      guard.reportLost('convert', 'b'),
      guard.reportLost('stream', 'c'),
    ]);
    expect(results.filter((r) => r === 'restart')).toHaveLength(1);
    expect(requestRestart).toHaveBeenCalledTimes(1);
    expect(state.restarts).toEqual([NOW]);
    expect(await guard.reportLost('probe', 'd')).toBe('ignored');
  });

  it('窓の中で上限に達していたら再起動せず、通知の出来事を1回積む', async () => {
    const { guard, state, requestRestart } = makeGuard({
      restarts: [NOW - 50 * MIN, NOW - 30 * MIN, NOW - 10 * MIN],
    });
    expect(await guard.reportLost('convert', 'cuInit error')).toBe('give_up');
    expect(requestRestart).not.toHaveBeenCalled();
    expect(guard.state).toBe('gave_up');
    expect(state.alerts).toEqual([
      {
        kind: 'gave_up',
        worker: 'recording-server',
        restarts: 3,
        windowMinutes: 60,
        source: 'convert',
        at: NOW,
      },
    ]);
    // 続けて知らせが来ても、通知は積み直さない
    expect(await guard.reportLost('probe', 'again')).toBe('give_up');
    expect(state.alerts).toHaveLength(1);
  });

  it('上限に達したままなら、GPU_ALERT_REPEAT_MSのあとに通知を積み直す', async () => {
    const { guard, state, clock } = makeGuard({
      restarts: [NOW - 50 * MIN, NOW - 30 * MIN, NOW - 10 * MIN],
    });
    await guard.reportLost('probe', 'x');
    // 履歴が窓の外になる前（2時間後でなく、窓の中を保つため履歴を更新して）に時刻だけ進める
    clock.now = NOW + GPU_ALERT_REPEAT_MS - MIN;
    state.restarts = [clock.now - 5 * MIN, clock.now - 4 * MIN, clock.now - 3 * MIN];
    await guard.reportLost('probe', 'x');
    expect(state.alerts).toHaveLength(1);
    clock.now = NOW + GPU_ALERT_REPEAT_MS + MIN;
    state.restarts = [clock.now - 5 * MIN, clock.now - 4 * MIN, clock.now - 3 * MIN];
    await guard.reportLost('probe', 'x');
    expect(state.alerts).toHaveLength(2);
  });

  it('窓が過ぎれば、上限に達していた状態からも立て直しを試す', async () => {
    const { guard, requestRestart, clock } = makeGuard({
      restarts: [NOW - 50 * MIN, NOW - 30 * MIN, NOW - 10 * MIN],
    });
    expect(await guard.reportLost('probe', 'x')).toBe('give_up');
    clock.now = NOW + 61 * MIN;
    expect(await guard.reportLost('probe', 'x')).toBe('restart');
    expect(requestRestart).toHaveBeenCalledTimes(1);
  });

  it('履歴を読めないときは再起動しない（数えられないまま繰り返さない）', async () => {
    const { guard, state, requestRestart } = makeGuard();
    state.fail = true;
    expect(await guard.reportLost('convert', 'x')).toBe('store_error');
    expect(requestRestart).not.toHaveBeenCalled();
    expect(guard.state).toBe('ok');
  });

  it('止めたあとの知らせは受けない', async () => {
    const { guard, requestRestart } = makeGuard();
    guard.stop();
    expect(await guard.reportLost('convert', 'x')).toBe('ignored');
    expect(requestRestart).not.toHaveBeenCalled();
  });
});

describe('GpuGuard.checkOnce', () => {
  const lost: GpuProbeResult = {
    state: 'lost',
    detail: 'Failed to initialize NVML: Unknown Error',
  };

  it('確認が続けて2回失敗したら、見失ったとみなして再起動を頼む', async () => {
    const probe = vi.fn(() => Promise.resolve(lost));
    const { guard, requestRestart } = makeGuard({ probe });
    await guard.checkOnce();
    expect(requestRestart).not.toHaveBeenCalled();
    await guard.checkOnce();
    expect(requestRestart).toHaveBeenCalledTimes(1);
  });

  it('1回の失敗のあとに見えれば、数え直す（一時的な不調では動かさない）', async () => {
    const results: GpuProbeResult[] = [lost, { state: 'ok' }, lost, { state: 'ok' }];
    const probe = vi.fn(() => Promise.resolve(results.shift() ?? { state: 'ok' as const }));
    const { guard, requestRestart } = makeGuard({ probe });
    for (let i = 0; i < 4; i += 1) await guard.checkOnce();
    expect(requestRestart).not.toHaveBeenCalled();
  });

  it('上限に達した状態でも、GPUが見えるようになれば解く', async () => {
    const results: GpuProbeResult[] = [lost, lost, { state: 'ok' }];
    const probe = vi.fn(() => Promise.resolve(results.shift() ?? { state: 'ok' as const }));
    const { guard } = makeGuard({
      probe,
      restarts: [NOW - 50 * MIN, NOW - 30 * MIN, NOW - 10 * MIN],
    });
    await guard.checkOnce();
    await guard.checkOnce();
    expect(guard.state).toBe('gave_up');
    await guard.checkOnce();
    expect(guard.state).toBe('ok');
  });

  it('nvidia-smiを起こせないときは何もしない', async () => {
    const probe = vi.fn(() =>
      Promise.resolve({ state: 'unavailable', detail: 'ENOENT' } as GpuProbeResult),
    );
    const { guard, requestRestart } = makeGuard({ probe });
    await guard.checkOnce();
    await guard.checkOnce();
    await guard.checkOnce();
    expect(requestRestart).not.toHaveBeenCalled();
  });

  it('確認の仕組みがなければ何もしない', async () => {
    const { guard, requestRestart } = makeGuard();
    await guard.checkOnce();
    expect(requestRestart).not.toHaveBeenCalled();
  });
});

describe('GpuGuard.start', () => {
  it('最初の確認と、その後の定期の確認を行い、止めると終わる', async () => {
    vi.useFakeTimers();
    try {
      const probe = vi.fn(() => Promise.resolve({ state: 'ok' } as GpuProbeResult));
      const { store } = memoryStore();
      const guard = new GpuGuard({
        workerName: 'recording-server',
        store,
        requestRestart: vi.fn(),
        log: pino({ level: 'silent' }),
        probe,
        probeIntervalMs: 1_000,
        probeFirstDelayMs: 100,
      });
      guard.start();
      await vi.advanceTimersByTimeAsync(99);
      expect(probe).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2);
      expect(probe).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(probe).toHaveBeenCalledTimes(2);
      guard.stop();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(probe).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Redisの置き場', () => {
  function fakeRedis() {
    const kv = new Map<string, string>();
    const lists = new Map<string, string[]>();
    const ttl = new Map<string, number>();
    const redis: GpuRedis = {
      get: (key) => Promise.resolve(kv.get(key) ?? null),
      set: (key, value, _mode, seconds) => {
        kv.set(key, value);
        ttl.set(key, seconds);
        return Promise.resolve('OK');
      },
      lpush: (key, value) => {
        lists.set(key, [value, ...(lists.get(key) ?? [])]);
        return Promise.resolve();
      },
      ltrim: (key, start, stop) => {
        lists.set(key, (lists.get(key) ?? []).slice(start, stop + 1));
        return Promise.resolve();
      },
      expire: (key, seconds) => {
        ttl.set(key, seconds);
        return Promise.resolve();
      },
    };
    return { redis, kv, lists, ttl };
  }

  it('履歴を窓の2倍の期限つきで書き、読み戻せる', async () => {
    const { redis, ttl } = fakeRedis();
    const store = createRedisGpuStore(redis, 'recording-server', {
      maxRestarts: 3,
      windowMs: 3_600_000,
    });
    expect(await store.loadRestarts()).toEqual([]);
    await store.saveRestarts([1, 2, 3]);
    expect(await store.loadRestarts()).toEqual([1, 2, 3]);
    expect(ttl.get('mirune:worker:recording-server:gpu-recovery')).toBe(7_200);
  });

  it('通知の出来事を一覧に積み、100件までに絞る', async () => {
    const { redis, lists } = fakeRedis();
    const store = createRedisGpuStore(redis, 'w', { maxRestarts: 3, windowMs: 3_600_000 });
    for (let i = 0; i < 105; i += 1) {
      await store.pushAlert({
        kind: 'gave_up',
        worker: 'w',
        restarts: 3,
        windowMinutes: 60,
        source: 'probe',
        at: i,
      });
    }
    expect(lists.get('mirune:gpu:alerts')).toHaveLength(100);
  });

  it('壊れた履歴は空として読む', () => {
    expect(parseRestarts(null)).toEqual([]);
    expect(parseRestarts('not json')).toEqual([]);
    expect(parseRestarts('{"a":1}')).toEqual([]);
    expect(parseRestarts('[1,"x",3]')).toEqual([1, 3]);
  });
});
