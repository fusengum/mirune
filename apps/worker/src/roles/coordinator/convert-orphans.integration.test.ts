import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { jobs, programMedia } from '@mirune/shared/db';
import { type World, startWorld } from '../../testing/world';
import {
  ORPHANED_CONVERT_GRACE_MS,
  requeueOrphanedConversions,
  syncQueuedJobs,
} from './convert-jobs';

/*
 * 変換中のまま取り残された行の見回り：生きているジョブ（変換の待ち・実行中、登録の待ち）がない状態が続いたら、待ちに戻す。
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
});

const statusOf = async (mediaId: number) =>
  (await world.db.select().from(programMedia).where(eq(programMedia.id, mediaId)))[0]?.status;

/** 時刻を進めながら見回りを呼ぶ */
function sweepAt(base: number) {
  return (offsetMs: number) =>
    requeueOrphanedConversions(world.deps({ now: () => new Date(base + offsetMs) }));
}

const delayed = { delay: 60_000 };

describe('取り残された変換の見回り', () => {
  it('生きているジョブがない状態が続くと、待ちに戻し、履歴の開いた行を失敗にする', async () => {
    const { mediaId, programId } = await world.addConverted({ status: 'encoding' });
    await world.db.insert(jobs).values({
      kind: 'convert',
      programId,
      mediaId,
      queue: 'convert',
      state: 'active',
      bullmqJobId: `convert-${mediaId}`,
    });
    const sweep = sweepAt(Date.now());

    // 最初に見たときは、まだ戻さない（変換が終わって登録のジョブを積む前の一瞬かもしれない）
    expect(await sweep(0)).toBe(0);
    expect(await statusOf(mediaId)).toBe('encoding');
    expect(await sweep(ORPHANED_CONVERT_GRACE_MS - 1)).toBe(0);

    expect(await sweep(ORPHANED_CONVERT_GRACE_MS)).toBe(1);
    expect(await statusOf(mediaId)).toBe('queued');
    const [history] = await world.db.select().from(jobs).where(eq(jobs.mediaId, mediaId));
    expect(history).toMatchObject({ state: 'failed' });
    expect(history?.error).toContain('待ちに戻した');
  });

  it('変換のジョブが生きている間は戻さない', async () => {
    const { mediaId } = await world.addConverted({ status: 'verifying' });
    await world.queues.convert.add('convert', {} as never, {
      jobId: `convert-${mediaId}`,
      ...delayed,
    });
    const sweep = sweepAt(Date.now());
    await sweep(0);
    expect(await sweep(10 * ORPHANED_CONVERT_GRACE_MS)).toBe(0);
    expect(await statusOf(mediaId)).toBe('verifying');
  });

  it('登録のジョブが待っている間は戻さない', async () => {
    const { mediaId } = await world.addConverted({ status: 'verifying' });
    await world.queues.registry.add(
      'registry',
      { kind: 'cleanup-cm-logos' },
      { jobId: `registry-${mediaId}`, ...delayed },
    );
    const sweep = sweepAt(Date.now());
    await sweep(0);
    expect(await sweep(10 * ORPHANED_CONVERT_GRACE_MS)).toBe(0);
    expect(await statusOf(mediaId)).toBe('verifying');
  });

  it('途中でジョブが現れたら数え直す。待ち・完了済みの行には触らない', async () => {
    const stuck = await world.addConverted({ status: 'encoding' });
    const queued = await world.addConverted({ status: 'queued' });
    const ready = await world.addConverted({ status: 'ready' });
    const sweep = sweepAt(Date.now());
    await sweep(0);
    const job = await world.queues.convert.add('convert', {} as never, {
      jobId: `convert-${stuck.mediaId}`,
      ...delayed,
    });
    await sweep(ORPHANED_CONVERT_GRACE_MS - 1);
    await job.remove();
    // ジョブが現れた回で数え直したので、猶予の長さが過ぎても、まだ戻さない
    expect(await sweep(ORPHANED_CONVERT_GRACE_MS)).toBe(0);
    expect(await statusOf(stuck.mediaId)).toBe('encoding');
    expect(await sweep(2 * ORPHANED_CONVERT_GRACE_MS)).toBe(1);
    expect(await statusOf(stuck.mediaId)).toBe('queued');
    expect(await statusOf(queued.mediaId)).toBe('queued');
    expect(await statusOf(ready.mediaId)).toBe('ready');
  });
});

describe('待ちの変換とキューの突き合わせ', () => {
  it('1件で失敗しても、残りの行は合わせる', async () => {
    const overwriteAt = new Date(Date.now() + 86_400_000);
    const broken = await world.addConverted({ status: 'queued', overwriteAt });
    const fine = await world.addConverted({ status: 'queued', overwriteAt });
    await world.queues.convert.add('convert', {} as never, {
      jobId: `convert-${fine.mediaId}`,
      priority: 1_000_000,
    });
    const deps = world.deps();
    const convert = new Proxy(deps.queues.convert, {
      get(target, key, receiver) {
        if (key === 'getJob') {
          return (id: string) =>
            id === `convert-${broken.mediaId}`
              ? Promise.reject(new Error('取り除く間に動き出した'))
              : target.getJob(id);
        }
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    const result = await syncQueuedJobs({ ...deps, queues: { ...deps.queues, convert } });
    // 失敗した行のあとの行も、優先度を合わせた
    expect(result.reprioritized).toBe(1);
  });
});
