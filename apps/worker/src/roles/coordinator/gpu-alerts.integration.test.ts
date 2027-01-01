import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { notifications, workers } from '@mirune/shared/db';
import { type GpuAlert, notificationTitle } from '@mirune/shared/domain';
import { redisKeys } from '@mirune/shared/queue';
import { type World, startWorld } from '../../testing/world';
import { importGpuAlerts } from './gpu-alerts';
import { registerWorker } from './workers';

/*
 * GPUを使えない状態が続いているときの通知：workerのguardがRedisの一覧に積んだ出来事を、coordinatorが取り出して通知にする。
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
  await world.db.delete(workers);
  await world.redis.del(redisKeys.gpuAlerts);
});

const alert = (over: Partial<GpuAlert> = {}): string =>
  JSON.stringify({
    kind: 'gave_up',
    worker: 'recording-server',
    restarts: 3,
    windowMinutes: 60,
    source: 'probe',
    at: Date.now(),
    ...over,
  } satisfies GpuAlert);

const rows = () => world.db.select().from(notifications).orderBy(notifications.id);

describe('importGpuAlerts', () => {
  it('積まれた出来事を通知にして、一覧を空にする', async () => {
    const deps = world.deps();
    await registerWorker(deps, {
      name: 'recording-server',
      roles: ['coordinator', 'encoder', 'streamer'],
      flavor: 'nvidia',
      concurrency: 1,
    });
    await world.redis.lpush(redisKeys.gpuAlerts, alert());

    expect(await importGpuAlerts(deps)).toEqual({ read: 1, queued: 1 });

    const recorded = await rows();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      kind: 'gpu_lost',
      severity: 'error',
      dedupeKey: 'gpu_lost:recording-server',
    });
    expect(notificationTitle('gpu_lost')).toBe('GPUを使用できなくなり、変換が停止しています');
    expect(recorded[0]?.message).toContain(
      'このマシン（録画サーバー）でGPUを使用できなくなりました',
    );
    expect(recorded[0]?.message).toContain('1時間の間に自動で3回');
    expect(await world.redis.llen(redisKeys.gpuAlerts)).toBe(0);
    expect(await world.queues.notify.count()).toBe(1);
  });

  it('利用者が付けたマシンの名前があれば、それで呼ぶ', async () => {
    const deps = world.deps();
    await registerWorker(deps, {
      name: 'recording-server',
      roles: ['coordinator', 'encoder', 'streamer'],
      flavor: 'nvidia',
      concurrency: 1,
    });
    await world.db.update(workers).set({ displayName: '書斎のPC' });
    await world.redis.lpush(redisKeys.gpuAlerts, alert());
    await importGpuAlerts(deps);
    expect((await rows())[0]?.message).toContain('書斎のPCでGPUを使用できなくなりました');
  });

  it('同じマシンの通知は30分に1回まで（続けて積まれても1件）', async () => {
    const deps = world.deps();
    await world.redis.lpush(redisKeys.gpuAlerts, alert(), alert());
    expect(await importGpuAlerts(deps)).toEqual({ read: 2, queued: 1 });
    expect(await rows()).toHaveLength(1);
  });

  it('マシンごとに別の通知にする。行のないマシンは「マシン」と呼ぶ', async () => {
    const deps = world.deps();
    await world.redis.lpush(
      redisKeys.gpuAlerts,
      alert({ worker: 'machine-a' }),
      alert({ worker: 'machine-b' }),
    );
    expect(await importGpuAlerts(deps)).toEqual({ read: 2, queued: 2 });
    expect(await rows()).toHaveLength(2);
    expect((await rows())[0]?.message).toContain('マシンでGPUを使用できなくなりました');
  });

  it('形が違う出来事は捨て、ほかの出来事は通知にする', async () => {
    const deps = world.deps();
    await world.redis.lpush(redisKeys.gpuAlerts, 'not json', alert());
    expect(await importGpuAlerts(deps)).toEqual({ read: 2, queued: 1 });
  });

  it('何も積まれていなければ何もしない', async () => {
    expect(await importGpuAlerts(world.deps())).toEqual({ read: 0, queued: 0 });
    expect(await rows()).toHaveLength(0);
  });
});
