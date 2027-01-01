import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { jobs, workers } from '@mirune/shared/db';
import { parseWorkerSettings } from '@mirune/shared/domain';
import { redisKeys } from '@mirune/shared/queue';
import { type World, startWorld } from '../../testing/world';
import { adoptStaleWorkers, heartbeat, looksLikeContainerId, registerWorker } from './workers';

/*
 * 変換ワーカーの登録：名前（MIRUNE_WORKER_NAME）が同じなら、コンテナを作り直しても同じ行に登録される。
 * 以前のコンテナIDの名前で増えた止まっている行は、この行にまとめる（設定の引き継ぎ、ジョブの履歴の付け替え）。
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
});

const identity = {
  name: 'recording-server',
  roles: ['coordinator', 'encoder', 'streamer'] as const,
  flavor: 'nvidia' as const,
  concurrency: 1,
};

describe('registerWorker', () => {
  it('同じ名前で起動し直しても行は1つのままで、設定の列は保たれる', async () => {
    const deps = world.deps();
    await registerWorker(deps, identity);
    await world.db
      .update(workers)
      .set({ concurrency: 3, displayName: '書斎のPC' })
      .where(eq(workers.name, identity.name));
    await registerWorker(deps, { ...identity, flavor: 'cpu', concurrency: 1 });
    const rows = await world.db.select().from(workers);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: 'recording-server',
      flavor: 'cpu',
      concurrency: 3,
      displayName: '書斎のPC',
    });
    const published = parseWorkerSettings(
      await deps.redis.hgetall(redisKeys.workerSettings(identity.name)),
    );
    expect(published?.concurrency).toBe(3);
  });

  it('起動のたびにバージョンを書き直し、バージョンがなければ空にする', async () => {
    const deps = world.deps();
    const read = async () => (await world.db.select().from(workers))[0]?.version;
    await registerWorker(deps, { ...identity, version: '0.12.0' });
    expect(await read()).toBe('0.12.0');
    await registerWorker(deps, { ...identity, version: '0.12.1' });
    expect(await read()).toBe('0.12.1');
    await registerWorker(deps, identity);
    expect(await read()).toBeNull();
  });

  it('コンテナIDの名前で増えた止まっている行をまとめ、設定とジョブの履歴を引き継ぐ', async () => {
    const deps = world.deps();
    const old = new Date(deps.now().getTime() - 60 * 60_000);
    const [stale1, stale2, alive, other] = await world.db
      .insert(workers)
      .values([
        {
          name: 'b11230dff7a9',
          roles: ['coordinator', 'encoder'],
          flavor: 'nvidia',
          encodeBackend: 'nvenc',
          concurrency: 2,
          encodeWindowStart: 1,
          encodeWindowEnd: 7,
          displayName: '前の名前',
          status: 'offline',
          lastHeartbeatAt: old,
        },
        {
          name: '0123456789ab',
          roles: ['coordinator', 'encoder'],
          flavor: 'nvidia',
          concurrency: 4,
          status: 'offline',
          lastHeartbeatAt: new Date(old.getTime() - 60_000),
        },
        // 心拍が新しい（動いている）コンテナIDの行はまとめない
        {
          name: 'fedcba987654',
          roles: ['encoder'],
          flavor: 'cpu',
          status: 'online',
          lastHeartbeatAt: deps.now(),
        },
        // コンテナIDに見えない名前（別のマシン）はまとめない
        {
          name: 'gpu-box',
          roles: ['encoder'],
          flavor: 'nvidia',
          status: 'offline',
          lastHeartbeatAt: old,
        },
      ])
      .returning();
    if (
      stale1 === undefined ||
      stale2 === undefined ||
      alive === undefined ||
      other === undefined
    ) {
      throw new Error('準備');
    }
    const fixture = await world.addConverted();
    await world.db.insert(jobs).values([
      {
        kind: 'convert',
        mediaId: fixture.mediaId,
        queue: 'convert',
        bullmqJobId: 'convert-a',
        workerId: stale1.id,
        state: 'completed',
      },
      {
        kind: 'convert',
        mediaId: fixture.mediaId,
        queue: 'convert',
        bullmqJobId: 'convert-b',
        workerId: stale2.id,
        state: 'failed',
      },
    ]);

    // 古い名前のRedisのキーが残っている（作り直しの前のコンテナが書いたもの）。まとめるものは消え、まとめないものは残る
    for (const name of ['b11230dff7a9', '0123456789ab', 'fedcba987654', 'gpu-box']) {
      for (const key of redisKeys.workerKeys(name)) await world.redis.set(key, '1');
    }

    await registerWorker(deps, identity);

    const rows = await world.db.select().from(workers).orderBy(workers.id);
    expect(rows.map((w) => w.name).sort()).toEqual(['fedcba987654', 'gpu-box', 'recording-server']);
    for (const name of ['b11230dff7a9', '0123456789ab']) {
      for (const key of redisKeys.workerKeys(name)) expect(await world.redis.exists(key)).toBe(0);
    }
    for (const name of ['fedcba987654', 'gpu-box']) {
      for (const key of redisKeys.workerKeys(name)) expect(await world.redis.exists(key)).toBe(1);
    }
    const self = rows.find((w) => w.name === 'recording-server');
    // 最後に動いていた古い行（stale1）の設定を引き継ぐ
    expect(self).toMatchObject({
      encodeBackend: 'nvenc',
      concurrency: 2,
      encodeWindowStart: 1,
      encodeWindowEnd: 7,
      displayName: '前の名前',
      status: 'online',
    });
    const jobRows = await world.db.select().from(jobs);
    expect(jobRows.every((j) => j.workerId === self?.id)).toBe(true);
    expect(world.logs.join('\n')).toContain('古いワーカーの行をまとめた');
  });

  it('すでに行があるとき（2回目以降の起動）は、古い行を消しても設定は上書きしない', async () => {
    const deps = world.deps();
    await registerWorker(deps, identity);
    await world.db.update(workers).set({ concurrency: 3 }).where(eq(workers.name, identity.name));
    await world.db.insert(workers).values({
      name: 'b11230dff7a9',
      roles: ['coordinator'],
      flavor: 'nvidia',
      concurrency: 8,
      status: 'offline',
      lastHeartbeatAt: new Date(deps.now().getTime() - 60 * 60_000),
    });
    await registerWorker(deps, identity);
    const rows = await world.db.select().from(workers);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.concurrency).toBe(3);
  });

  it('作り直しの直後で古い行の心拍がまだ新しいときは、心拍が古くなってから心拍のたびにまとめ、設定を引き継ぐ', async () => {
    const start = new Date();
    const deps = world.deps({ now: () => start });
    await world.db.insert(workers).values({
      name: 'b11230dff7a9',
      roles: ['coordinator'],
      flavor: 'nvidia',
      concurrency: 2,
      displayName: '前の名前',
      status: 'online',
      lastHeartbeatAt: new Date(start.getTime() - 30_000),
    });
    await registerWorker(deps, { ...identity, name: 'fresh-server' });
    expect(await world.db.select().from(workers)).toHaveLength(2);

    const later = world.deps({ now: () => new Date(start.getTime() + 6 * 60_000) });
    await heartbeat(later, 'fresh-server');
    const rows = await world.db.select().from(workers);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: 'fresh-server',
      concurrency: 2,
      displayName: '前の名前',
    });
  });

  it('adoptStaleWorkersはまとめるものがなければ何もしない', async () => {
    const deps = world.deps();
    await registerWorker(deps, identity);
    const [self] = await world.db.select().from(workers);
    if (self === undefined) throw new Error('self');
    expect(
      await adoptStaleWorkers(deps, { id: self.id, name: self.name, takeSettings: true }),
    ).toEqual({
      adoptedIds: [],
      settingsTaken: false,
      jobsMoved: 0,
    });
  });

  it('looksLikeContainerId', () => {
    expect(looksLikeContainerId('b11230dff7a9')).toBe(true);
    expect(looksLikeContainerId('recording-server')).toBe(false);
    expect(looksLikeContainerId('server1')).toBe(false);
    expect(looksLikeContainerId('b11230dff7a')).toBe(false);
  });
});
