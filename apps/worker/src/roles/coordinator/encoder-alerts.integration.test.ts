import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { jobs, notifications, workers } from '@mirune/shared/db';
import { notificationTitle } from '@mirune/shared/domain';
import { type World, startWorld } from '../../testing/world';
import { checkEncoderAvailability, checkSoftwareFallbackStreak } from './encoder-alerts';
import { registerWorker } from './workers';

/*
 * 変換のエンコーダーの通知：使えるエンコーダーがないマシンと、ソフトウェアへの切り替えが続いたとき（docs/design/encoders.md §5.2、§5.3）。
 */

let world: World;

beforeAll(async () => {
  world = await startWorld();
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  await world.db.delete(jobs);
  await world.db.delete(workers);
});

const rows = () => world.db.select().from(notifications).orderBy(notifications.id);

async function register(capabilities: Record<string, unknown>, flavor: 'nvidia' | 'cpu' = 'cpu') {
  await registerWorker(world.deps(), {
    name: 'recording-server',
    roles: ['coordinator', 'encoder', 'streamer'],
    flavor,
    concurrency: 1,
    capabilities,
  });
}

describe('checkEncoderAvailability', () => {
  it('自動でハードウェアがなければ（ソフトウェアはあっても）通知する', async () => {
    await register({ encoders: ['software'] });
    expect(await checkEncoderAvailability(world.deps())).toBe(1);
    const recorded = await rows();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      kind: 'encoder_unavailable',
      severity: 'error',
      dedupeKey: 'encoder_unavailable:recording-server',
    });
    expect(notificationTitle('encoder_unavailable')).toBe(
      '利用できるエンコーダーがなく、変換を開始できません',
    );
    expect(recorded[0]?.message).toContain(
      'このマシン（録画サーバー）で変換に使用できるGPUが見つかりません',
    );
    expect(await world.queues.notify.count()).toBe(1);
  });

  it('名前で選んだエンコーダーを使えないときも通知する（理由の文が変わる）', async () => {
    await register({ encoders: ['software'] });
    await world.db.update(workers).set({ encodeBackend: 'nvenc' });
    await checkEncoderAvailability(world.deps());
    expect((await rows())[0]?.message).toContain('設定したエンコーダーを使用できません');
  });

  it('使えるものがあれば通知しない。ソフトウェアを選んでいれば、GPUがなくても通知しない', async () => {
    await register({ encoders: ['nvenc', 'software'] }, 'nvidia');
    expect(await checkEncoderAvailability(world.deps())).toBe(0);
    await world.db.update(workers).set({ encodeBackend: 'software' });
    expect(await checkEncoderAvailability(world.deps())).toBe(0);
    expect(await rows()).toHaveLength(0);
  });

  it('古いバージョンが書いた行（encodersがない）は、分からないので通知しない', async () => {
    await register({});
    expect(await checkEncoderAvailability(world.deps())).toBe(0);
  });

  it('30分のうちは、同じマシンの通知を重ねて出さない', async () => {
    await register({ encoders: [] });
    expect(await checkEncoderAvailability(world.deps())).toBe(1);
    expect(await checkEncoderAvailability(world.deps())).toBe(0);
    expect(await rows()).toHaveLength(1);
  });
});

describe('checkSoftwareFallbackStreak', () => {
  const addJob = (n: number, metrics: Record<string, unknown>) =>
    world.db.insert(jobs).values({
      kind: 'convert',
      queue: 'convert',
      bullmqJobId: `convert-${n}`,
      state: 'completed',
      finishedAt: new Date(Date.UTC(2026, 10, 14, 0, n)),
      metrics,
    });

  it('直近3件が続けて切り替えなら通知する', async () => {
    for (const n of [1, 2, 3]) await addJob(n, { softwareFallback: true });
    expect(await checkSoftwareFallbackStreak(world.deps())).toBe(true);
    const recorded = await rows();
    expect(recorded[0]).toMatchObject({ kind: 'software_fallback', severity: 'warning' });
    expect(recorded[0]?.message).toContain('直近3件');
  });

  it('途中に通常の変換が挟まれば、通知しない。3件に満たなくても通知しない', async () => {
    await addJob(1, { softwareFallback: true });
    await addJob(2, { encoder: 'nvenc' });
    await addJob(3, { softwareFallback: true });
    expect(await checkSoftwareFallbackStreak(world.deps())).toBe(false);
    await world.db.delete(jobs);
    await addJob(1, { softwareFallback: true });
    await addJob(2, { softwareFallback: true });
    expect(await checkSoftwareFallbackStreak(world.deps())).toBe(false);
    expect(await rows()).toHaveLength(0);
  });
});
