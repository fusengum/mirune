import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTranscodeReporter } from './transcode-report';

const KEY = 'mirune:worker:server1:transcodes';

function fakeStore() {
  const calls: string[] = [];
  return {
    calls,
    store: {
      set: (key: string, value: string, _mode: 'EX', seconds: number) => {
        calls.push(`set ${key} ${value} ${seconds}`);
        return Promise.resolve('OK');
      },
      del: (key: string) => {
        calls.push(`del ${key}`);
        return Promise.resolve(1);
      },
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('createTranscodeReporter', () => {
  it('数が変わったらすぐ、期限つきで書く。0のときは消す', async () => {
    const { calls, store } = fakeStore();
    const reporter = createTranscodeReporter({
      store,
      workerName: 'server1',
      count: () => 0,
      log: pino({ level: 'silent' }),
      ttlSeconds: 30,
    });
    reporter.publish(2);
    reporter.publish(0);
    await Promise.resolve();
    await reporter.stop();
    expect(calls.slice(0, 2)).toEqual([`set ${KEY} 2 30`, `del ${KEY}`]);
  });

  it('定期に書き直す（心拍）。streamerが落ちて止まれば、期限で消える', async () => {
    vi.useFakeTimers();
    const { calls, store } = fakeStore();
    let count = 1;
    const reporter = createTranscodeReporter({
      store,
      workerName: 'server1',
      count: () => count,
      log: pino({ level: 'silent' }),
      refreshMs: 10_000,
      ttlSeconds: 30,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    count = 2;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toEqual([`set ${KEY} 1 30`, `set ${KEY} 2 30`]);
    await reporter.stop();
    // 止めたあとは書かない（消したあとに書き直さない）
    reporter.publish(3);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls[calls.length - 1]).toBe(`del ${KEY}`);
  });

  it('Redisに書けなくても例外を出さない', async () => {
    const reporter = createTranscodeReporter({
      store: {
        set: () => Promise.reject(new Error('down')),
        del: () => Promise.reject(new Error('down')),
      },
      workerName: 'server1',
      count: () => 1,
      log: pino({ level: 'silent' }),
    });
    reporter.publish(1);
    await expect(reporter.stop()).resolves.toBeUndefined();
  });
});
