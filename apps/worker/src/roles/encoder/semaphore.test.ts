import { describe, expect, it } from 'vitest';
import { PrioritySemaphore, SemaphoreBlocked } from './semaphore';

/** 終わらせるまで走り続ける仕事 */
function job(semaphore: PrioritySemaphore, priority: number, log: string[], name: string) {
  let finish: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const done = semaphore
    .run(priority, async () => {
      log.push(`start ${name}`);
      await gate;
      log.push(`end ${name}`);
    })
    .catch((error: unknown) => {
      log.push(`rejected ${name} ${error instanceof SemaphoreBlocked ? 'blocked' : 'error'}`);
    });
  return { finish, done };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('PrioritySemaphore', () => {
  it('上限まで同時に走り、空いたらpriorityの小さいものから渡す', async () => {
    const semaphore = new PrioritySemaphore(1);
    const log: string[] = [];
    const a = job(semaphore, 1, log, 'a');
    const b = job(semaphore, 1, log, 'b');
    const c = job(semaphore, 0, log, 'c');
    await tick();
    expect(log).toEqual(['start a']);
    a.finish();
    await tick();
    expect(log).toContain('start c');
    expect(log).not.toContain('start b');
    c.finish();
    await tick();
    b.finish();
    await Promise.all([a.done, b.done, c.done]);
    expect(log).toEqual(['start a', 'end a', 'start c', 'end c', 'start b', 'end b']);
  });

  it('上限を下げたら、走っているものは止めず、終わっても次を渡さない（上限まで減るまで）', async () => {
    const semaphore = new PrioritySemaphore(2);
    const log: string[] = [];
    const a = job(semaphore, 1, log, 'a');
    const b = job(semaphore, 1, log, 'b');
    const c = job(semaphore, 1, log, 'c');
    await tick();
    expect(log).toEqual(['start a', 'start b']);
    // 視聴が始まって、上限が1に下がる。aとbは走り続ける
    semaphore.setLimit(1);
    await tick();
    expect(log).toEqual(['start a', 'start b']);
    // aが終わっても、まだbが走っているのでcは始めない
    a.finish();
    await tick();
    expect(log).not.toContain('start c');
    // bが終わって初めてcが始まる
    b.finish();
    await tick();
    expect(log).toContain('start c');
    c.finish();
    await Promise.all([a.done, b.done, c.done]);
  });

  it('上限を戻したら、待っているものに空きを渡す', async () => {
    const semaphore = new PrioritySemaphore(1);
    const log: string[] = [];
    const a = job(semaphore, 1, log, 'a');
    const b = job(semaphore, 1, log, 'b');
    await tick();
    semaphore.setLimit(2);
    await tick();
    expect(log).toEqual(['start a', 'start b']);
    a.finish();
    b.finish();
    await Promise.all([a.done, b.done]);
  });

  it('始めない状態にしたpriorityは、待っているものを取り下げ、新しく来たものも断る。動いているものは走らせる', async () => {
    const semaphore = new PrioritySemaphore(1);
    const log: string[] = [];
    const urgent = job(semaphore, 0, log, 'urgent');
    const waiting = job(semaphore, 1, log, 'waiting');
    await tick();
    semaphore.setBlocked(1, true);
    await tick();
    expect(log).toEqual(['start urgent', 'rejected waiting blocked']);
    const late = job(semaphore, 1, log, 'late');
    await late.done;
    expect(log).toContain('rejected late blocked');
    // 動いているものは終わりまで走る。空いた枠は、始めないpriorityには渡らない
    urgent.finish();
    await Promise.all([urgent.done, waiting.done]);
    expect(log).toContain('end urgent');
    expect(log).not.toContain('start waiting');
    expect(semaphore.isBlocked(1)).toBe(true);
    // 戻したら、また始められる
    semaphore.setBlocked(1, false);
    const again = job(semaphore, 1, log, 'again');
    await tick();
    expect(log).toContain('start again');
    again.finish();
    await again.done;
  });

  it('始めないpriorityを取り下げても、ほかのpriorityの待ちには触らない', async () => {
    const semaphore = new PrioritySemaphore(1);
    const log: string[] = [];
    const first = job(semaphore, 0, log, 'first');
    const second = job(semaphore, 0, log, 'second');
    const normal = job(semaphore, 1, log, 'normal');
    await tick();
    semaphore.setBlocked(1, true);
    await tick();
    expect(log).toEqual(['start first', 'rejected normal blocked']);
    first.finish();
    await tick();
    expect(log).toContain('start second');
    second.finish();
    await Promise.all([first.done, second.done, normal.done]);
  });
});
