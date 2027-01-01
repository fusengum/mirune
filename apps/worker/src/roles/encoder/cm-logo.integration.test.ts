import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type CmLogoFramePayload,
  type CmLogoPayload,
  type MiruneQueues,
  createQueues,
  createRedisConnection,
  jobIds,
  redisKeys,
} from '@mirune/shared/queue';
import { type TestService, startTestRedis } from '@mirune/shared/testing';
import { MockMirakc } from '../../testing/mock-mirakc';
import { startCmLogoFrameWorker, startCmLogoWorker } from './cm-logo';

/*
 * ロゴ作りのWorker（encoder）の結合テスト：本物のRedis。仕事の中身（ffmpeg）までは行かず、
 * 中止の合図、更新の合図での先送り、このMirune全体の鍵、失敗の登録（register-cm-failed）を見る。
 * 場面の1枚（cm-logo-frame）は、鍵・急ぎの変換・更新の合図を待たずに動くことを見る。
 */

let service: TestService;
let redis: Redis;
let queues: MiruneQueues;
let base: string;
const mock = new MockMirakc();
let baseUrl: string;
let worker: Worker<CmLogoPayload> | null = null;
let frameWorker: Worker<CmLogoFramePayload> | null = null;
const stop = new AbortController();

beforeAll(async () => {
  service = await startTestRedis();
  redis = createRedisConnection(service.url);
  queues = createQueues(redis);
  base = await mkdtemp(join(tmpdir(), 'mirune-cm-worker-'));
  baseUrl = await mock.start();
}, 120_000);

afterEach(async () => {
  await worker?.close();
  worker = null;
  await frameWorker?.close();
  frameWorker = null;
  await redis.flushdb();
});

afterAll(async () => {
  stop.abort();
  await queues.close();
  await redis.quit();
  await mock.stop();
  await service.stop();
  await rm(base, { recursive: true, force: true });
});

const workerOptions = () => ({
  redis,
  queues,
  workerName: 'test',
  ffmpeg: 'ffmpeg',
  ffprobe: 'ffprobe',
  cm: {
    dtvindex: '/nonexistent',
    chapterExe: '/nonexistent',
    logoframe: '/nonexistent',
    joinLogoScp: '/nonexistent',
    jlDir: '/nonexistent',
  },
  config: {
    workDir: join(base, 'work'),
    logDir: join(base, 'logs'),
    archiveRoot: base,
    ringRoot: join(base, 'ring'),
  },
  log: pino({ level: 'silent' }),
  stopSignal: stop.signal,
});

function startFrames(): Worker<CmLogoFramePayload> {
  frameWorker = startCmLogoFrameWorker(workerOptions());
  return frameWorker;
}

function start(): Worker<CmLogoPayload> {
  worker = startCmLogoWorker({ ...workerOptions(), cancelPollMs: 50 });
  return worker;
}

const common = (logoId: number) => ({
  logoId,
  channelId: 1,
  serviceId: 211,
  attempt: 1,
  mirakcABaseUrl: baseUrl,
  targetStorage: { id: 1, path: join(base, 'storage') },
  // mockのmirakcに記録がない（上書きされた）
  source: { recorder: 'ch_1', recordId: 1, programId: null, expectedSizeBytes: 0, durationMs: 0 },
});

const scan = (logoId: number): CmLogoPayload => ({
  kind: 'logo-scan',
  ...common(logoId),
  frame: { width: 1440, height: 1080 },
  rect: { x: 1200, y: 40, w: 120, h: 60 },
});

const frames = (logoId: number): CmLogoFramePayload => ({
  kind: 'logo-frames',
  ...common(logoId),
  round: 0,
});

async function until<T>(check: () => Promise<T | null>, what: string): Promise<T> {
  const limit = Date.now() + 15_000;
  for (;;) {
    const value = await check();
    if (value !== null) return value;
    if (Date.now() > limit) throw new Error(`待っても起きなかった：${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('ロゴ作りのWorker', () => {
  it('失敗は理由をつけてregistryに登録し、仕事は終わりにする（再試行しない）', async () => {
    start();
    const payload = scan(11);
    await queues.cmLogo.add(payload.kind, payload, { jobId: jobIds.cmLogo(11, payload.kind, 1) });
    const registered = await until(async () => {
      const [job] = await queues.registry.getJobs(['waiting', 'prioritized']);
      return job?.data ?? null;
    }, '失敗の登録');
    expect(registered).toMatchObject({
      kind: 'register-cm-failed',
      logoId: 11,
      attempt: 1,
      step: 'logo-scan',
      reason: 'record_gone',
    });
    const job = await queues.cmLogo.getJob(jobIds.cmLogo(11, payload.kind, 1));
    expect(
      await until(async () => ((await job?.isCompleted()) === true ? true : null), '完了'),
    ).toBe(true);
    expect((await queues.cmLogo.getJob(jobIds.cmLogo(11, payload.kind, 1)))?.returnvalue).toEqual({
      failed: 'record_gone',
    });
    // このMirune全体の鍵は返してある
    expect(await redis.exists(redisKeys.cmLogoLock)).toBe(0);
  });

  it('中止の合図が先に置かれていれば始めない', async () => {
    await redis.set(redisKeys.cmLogoCancel(12), '1');
    start();
    const payload = scan(12);
    await queues.cmLogo.add(payload.kind, payload, { jobId: jobIds.cmLogo(12, payload.kind, 1) });
    const done = await until(async () => {
      const job = await queues.cmLogo.getJob(jobIds.cmLogo(12, payload.kind, 1));
      return (await job?.isCompleted()) === true ? job : null;
    }, '完了');
    expect(done?.returnvalue).toEqual({ cancelled: true });
    expect(await queues.registry.getJobCounts('waiting')).toMatchObject({ waiting: 0 });
  });

  it('更新の合図があるか、ほかのマシンが鍵を持っていれば、あとに回す', async () => {
    await redis.set(redisKeys.convertDrain, new Date().toISOString());
    start();
    const payload = scan(13);
    await queues.cmLogo.add(payload.kind, payload, { jobId: jobIds.cmLogo(13, payload.kind, 1) });
    await until(
      async () => ((await queues.cmLogo.getJobCounts('delayed')).delayed === 1 ? true : null),
      '先送り',
    );
    expect(await queues.registry.getJobCounts('waiting')).toMatchObject({ waiting: 0 });

    await redis.del(redisKeys.convertDrain);
    await redis.set(redisKeys.cmLogoLock, 'other-machine', 'PX', 60_000);
    const second = scan(14);
    await queues.cmLogo.add(second.kind, second, { jobId: jobIds.cmLogo(14, second.kind, 1) });
    await until(
      async () => ((await queues.cmLogo.getJobCounts('delayed')).delayed === 2 ? true : null),
      '鍵を待って先送り',
    );
  });
});

describe('場面の1枚のWorker', () => {
  it('ほかのロゴ作りが鍵を持ち、急ぎの変換が待ち、更新の合図があっても、すぐに動く', async () => {
    await redis.set(redisKeys.cmLogoLock, 'other-machine', 'PX', 60_000);
    await redis.set(redisKeys.convertDrain, new Date().toISOString());
    await redis.set(redisKeys.cmLogoCancel(21), '1');
    startFrames();
    const payload = frames(21);
    await queues.cmLogoFrame.add(payload.kind, payload, {
      jobId: jobIds.cmLogo(21, payload.kind, 1),
    });
    const registered = await until(async () => {
      const [job] = await queues.registry.getJobs(['waiting', 'prioritized']);
      return job?.data ?? null;
    }, '失敗の登録');
    // 記録がないので失敗するが、先送りされずに中身まで動いた
    expect(registered).toMatchObject({
      kind: 'register-cm-failed',
      logoId: 21,
      step: 'logo-frames',
      reason: 'record_gone',
    });
    expect(await queues.cmLogoFrame.getJobCounts('delayed')).toMatchObject({ delayed: 0 });
    // 鍵はほかのマシンのまま
    expect(await redis.get(redisKeys.cmLogoLock)).toBe('other-machine');
  });
});
