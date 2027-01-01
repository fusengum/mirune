import { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestService, startTestRedis } from '../testing';
import { type RegistryPayload, addReplacingFinished, createRedisConnection } from './index';

const origin = (playOriginPts: number): RegistryPayload => ({
  kind: 'register-cm-origin',
  mediaId: 1,
  playOriginPts,
});

describe('addReplacingFinished', () => {
  let redis: TestService;
  let connection: Redis;
  let queue: Queue<RegistryPayload>;

  beforeAll(async () => {
    redis = await startTestRedis();
    connection = createRedisConnection(redis.url);
    queue = new Queue<RegistryPayload>('registry-test', { connection });
  });

  afterAll(async () => {
    await queue.close();
    connection.disconnect();
    await redis.stop();
  });

  it('同じIDの失敗したジョブが残っていても、新しい依頼を積む', async () => {
    const jobId = 'registry-failed';
    await queue.add('registry', origin(1), { jobId, attempts: 1, removeOnFail: { age: 3600 } });
    const workerConnection = createRedisConnection(redis.url);
    const worker = new Worker<RegistryPayload>(
      'registry-test',
      () => Promise.reject(new Error('DBに繋がらない')),
      { connection: workerConnection },
    );
    await new Promise<void>((resolve) => {
      worker.once('failed', () => {
        resolve();
      });
    });
    await worker.close();
    workerConnection.disconnect();
    expect(await (await queue.getJob(jobId))?.getState()).toBe('failed');

    // そのまま積むと弾かれる
    await queue.add('registry', origin(2), { jobId });
    expect((await queue.getJob(jobId))?.data).toEqual(origin(1));

    await addReplacingFinished(queue, 'registry', origin(3), { jobId });
    const job = await queue.getJob(jobId);
    expect(await job?.getState()).toBe('waiting');
    expect(job?.data).toEqual(origin(3));
  });

  it('待っているジョブはそのままにする', async () => {
    const jobId = 'registry-waiting';
    await queue.add('registry', origin(1), { jobId });
    await addReplacingFinished(queue, 'registry', origin(2), { jobId });
    expect((await queue.getJob(jobId))?.data).toEqual(origin(1));
  });
});
