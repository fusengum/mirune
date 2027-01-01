import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { WorkerSettings } from '@mirune/shared/domain';
import { PrioritySemaphore } from './semaphore';
import { ConvertThrottle, NORMAL_PRIORITY, type PausableWorker, URGENT_PRIORITY } from './throttle';

const settings = (over: Partial<WorkerSettings> = {}): WorkerSettings => ({
  encodeBackend: 'nvenc',
  streamBackend: 'auto',
  concurrency: 2,
  windowStart: null,
  windowEnd: null,
  ...over,
});

function setup(initial: WorkerSettings = settings()) {
  const calls: string[] = [];
  const urgentCalls: string[] = [];
  const semaphore = new PrioritySemaphore(initial.concurrency);
  const pausable = (sink: string[]): PausableWorker => ({
    concurrency: initial.concurrency,
    pause: () => {
      sink.push('pause');
      return Promise.resolve();
    },
    resume: () => {
      sink.push('resume');
      return Promise.resolve();
    },
    start: () => {
      sink.push('start');
    },
  });
  const urgent = pausable(urgentCalls);
  const normal = pausable(calls);
  const throttle = new ConvertThrottle({
    semaphore,
    urgent,
    normal,
    log: pino({ level: 'silent' }),
  });
  throttle.setSettings(initial);
  return { throttle, semaphore, urgent, normal, calls, urgentCalls };
}

/** 日本時間の時刻をDateにする */
const jst = (hour: number, minute = 0, day = 8) =>
  new Date(Date.UTC(2026, 10, day, hour - 9, minute));

describe('ConvertThrottleの同時数（視聴中は減らす）', () => {
  it('視聴のトランスコードの本数だけ減らし、終わったら戻す', async () => {
    const { throttle, semaphore, urgent, normal } = setup(settings({ concurrency: 3 }));
    await throttle.apply(jst(12));
    expect(semaphore.currentLimit).toBe(3);
    throttle.setActive(1);
    await throttle.apply(jst(12));
    expect(semaphore.currentLimit).toBe(2);
    expect(urgent.concurrency).toBe(2);
    expect(normal.concurrency).toBe(2);
    throttle.setActive(5);
    await throttle.apply(jst(12));
    expect(semaphore.currentLimit).toBe(1);
    throttle.setActive(0);
    await throttle.apply(jst(12));
    expect(semaphore.currentLimit).toBe(3);
    expect(normal.concurrency).toBe(3);
  });

  it('設定の同時数が1なら、視聴中でも1のまま', async () => {
    const { throttle, semaphore } = setup(settings({ concurrency: 1 }));
    throttle.setActive(2);
    await throttle.apply(jst(12));
    expect(semaphore.currentLimit).toBe(1);
  });

  it('設定が変わったら、視聴の数を引いた数に決め直す。読めない設定は前のまま', async () => {
    const { throttle, semaphore } = setup(settings({ concurrency: 2 }));
    throttle.setActive(1);
    await throttle.apply(jst(12));
    expect(semaphore.currentLimit).toBe(1);
    throttle.setSettings(settings({ concurrency: 4 }));
    await throttle.apply(jst(12));
    expect(semaphore.currentLimit).toBe(3);
    throttle.setSettings(null);
    await throttle.apply(jst(12));
    expect(semaphore.currentLimit).toBe(3);
  });
});

describe('ConvertThrottleの変換する時間帯', () => {
  it('時間帯を決めていなければ、起動時に動かし始め、止めない', async () => {
    const { throttle, calls, semaphore } = setup();
    await throttle.apply(jst(3));
    await throttle.apply(jst(15));
    expect(calls).toEqual(['start']);
    expect(semaphore.isBlocked(NORMAL_PRIORITY)).toBe(false);
  });

  it('時間帯の外で起動したら動かさず、中に入ったら動かし始める', async () => {
    const { throttle, calls, semaphore } = setup(settings({ windowStart: 1, windowEnd: 7 }));
    await throttle.apply(jst(12));
    await throttle.apply(jst(12, 5));
    expect(calls).toEqual([]);
    expect(semaphore.isBlocked(NORMAL_PRIORITY)).toBe(true);
    expect(throttle.windowOpen).toBe(false);
    await throttle.apply(jst(1));
    expect(calls).toEqual(['start']);
    expect(semaphore.isBlocked(NORMAL_PRIORITY)).toBe(false);
    expect(throttle.windowOpen).toBe(true);
  });

  it('時間帯の終わりで止め、次の日の始まりで再開する（終了の時刻は含まない）', async () => {
    const { throttle, calls, semaphore } = setup(settings({ windowStart: 1, windowEnd: 7 }));
    await throttle.apply(jst(6, 59));
    expect(calls).toEqual(['start']);
    await throttle.apply(jst(7));
    expect(calls).toEqual(['start', 'pause']);
    expect(semaphore.isBlocked(NORMAL_PRIORITY)).toBe(true);
    // 外の間は、何度確かめても止め直さない
    await throttle.apply(jst(8));
    await throttle.apply(jst(23, 59));
    expect(calls).toEqual(['start', 'pause']);
    await throttle.apply(jst(1, 0, 9));
    expect(calls).toEqual(['start', 'pause', 'resume']);
  });

  it('日をまたぐ時間帯（22時〜6時）を正しく扱う', async () => {
    const { throttle, calls } = setup(settings({ windowStart: 22, windowEnd: 6 }));
    await throttle.apply(jst(21, 59));
    expect(calls).toEqual([]);
    await throttle.apply(jst(22));
    expect(calls).toEqual(['start']);
    await throttle.apply(jst(0, 30, 9));
    await throttle.apply(jst(5, 59, 9));
    expect(calls).toEqual(['start']);
    await throttle.apply(jst(6, 0, 9));
    expect(calls).toEqual(['start', 'pause']);
  });

  it('時間帯を変えて常時に戻したら、止まっていた変換を再開する', async () => {
    const { throttle, calls } = setup(settings({ windowStart: 1, windowEnd: 7 }));
    await throttle.apply(jst(3));
    await throttle.apply(jst(8));
    expect(calls).toEqual(['start', 'pause']);
    throttle.setSettings(settings({ windowStart: null, windowEnd: null }));
    await throttle.apply(jst(8, 1));
    expect(calls).toEqual(['start', 'pause', 'resume']);
  });

  it('時間帯の外でも、同時数は決め直される', async () => {
    const { throttle, semaphore } = setup(
      settings({ concurrency: 2, windowStart: 1, windowEnd: 7 }),
    );
    await throttle.apply(jst(12));
    throttle.setActive(1);
    await throttle.apply(jst(12));
    expect(semaphore.currentLimit).toBe(1);
  });
});

describe('ConvertThrottleの更新の合図（drain）', () => {
  it('合図が置かれたらconvertもconvert-urgentも止め、semaphoreも閉じる。外れたら再開する', async () => {
    const { throttle, calls, urgentCalls, semaphore } = setup();
    await throttle.apply(jst(12));
    expect(calls).toEqual(['start']);
    expect(urgentCalls).toEqual(['start']);
    throttle.setDraining(true);
    await throttle.apply(jst(12, 1));
    expect(calls).toEqual(['start', 'pause']);
    expect(urgentCalls).toEqual(['start', 'pause']);
    expect(semaphore.isBlocked(NORMAL_PRIORITY)).toBe(true);
    expect(semaphore.isBlocked(URGENT_PRIORITY)).toBe(true);
    // 置かれている間は、何度確かめても止め直さない
    await throttle.apply(jst(12, 2));
    expect(calls).toEqual(['start', 'pause']);
    throttle.setDraining(false);
    await throttle.apply(jst(12, 3));
    expect(calls).toEqual(['start', 'pause', 'resume']);
    expect(urgentCalls).toEqual(['start', 'pause', 'resume']);
    expect(semaphore.isBlocked(NORMAL_PRIORITY)).toBe(false);
    expect(semaphore.isBlocked(URGENT_PRIORITY)).toBe(false);
  });

  it('合図が置かれたまま起動したら、どちらも動かさず、外れたら動かし始める', async () => {
    const { throttle, calls, urgentCalls, semaphore } = setup();
    throttle.setDraining(true);
    await throttle.apply(jst(12));
    await throttle.apply(jst(12, 5));
    expect(calls).toEqual([]);
    expect(urgentCalls).toEqual([]);
    expect(semaphore.isBlocked(URGENT_PRIORITY)).toBe(true);
    throttle.setDraining(false);
    await throttle.apply(jst(12, 6));
    expect(calls).toEqual(['start']);
    expect(urgentCalls).toEqual(['start']);
  });

  it('時間帯の外で合図が外れても、convertは動かさない（convert-urgentだけ再開）', async () => {
    const { throttle, calls, urgentCalls } = setup(settings({ windowStart: 1, windowEnd: 7 }));
    await throttle.apply(jst(12));
    expect(calls).toEqual([]);
    expect(urgentCalls).toEqual(['start']);
    throttle.setDraining(true);
    await throttle.apply(jst(12, 1));
    expect(urgentCalls).toEqual(['start', 'pause']);
    throttle.setDraining(false);
    await throttle.apply(jst(12, 2));
    expect(calls).toEqual([]);
    expect(urgentCalls).toEqual(['start', 'pause', 'resume']);
  });

  it('合図のあいだに時間帯に入っても、合図が外れるまでconvertを動かさない', async () => {
    const { throttle, calls } = setup(settings({ windowStart: 1, windowEnd: 7 }));
    throttle.setDraining(true);
    await throttle.apply(jst(12));
    await throttle.apply(jst(2, 0, 9));
    expect(calls).toEqual([]);
    expect(throttle.windowOpen).toBe(true);
    throttle.setDraining(false);
    await throttle.apply(jst(2, 1, 9));
    expect(calls).toEqual(['start']);
  });
});

describe('ConvertThrottleの使えるエンコーダーがないとき', () => {
  it('最初から使えなければどちらも始めず、使えるようになったら始める', async () => {
    const { throttle, calls, urgentCalls } = setup();
    throttle.setUnavailable(true);
    await throttle.apply(jst(12));
    expect(calls).toEqual([]);
    expect(urgentCalls).toEqual([]);
    throttle.setUnavailable(false);
    await throttle.apply(jst(12));
    expect(calls).toEqual(['start']);
    expect(urgentCalls).toEqual(['start']);
  });

  it('動作中に使えなくなったら、どちらも取るのをやめ、戻ったら再開する', async () => {
    const { throttle, calls, urgentCalls } = setup();
    await throttle.apply(jst(12));
    throttle.setUnavailable(true);
    await throttle.apply(jst(12));
    expect(calls).toEqual(['start', 'pause']);
    expect(urgentCalls).toEqual(['start', 'pause']);
    throttle.setUnavailable(false);
    await throttle.apply(jst(12));
    expect(calls).toEqual(['start', 'pause', 'resume']);
    expect(urgentCalls).toEqual(['start', 'pause', 'resume']);
  });
});
