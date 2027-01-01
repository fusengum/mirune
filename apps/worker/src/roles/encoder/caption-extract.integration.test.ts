import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type CaptionExtractPayload,
  type MiruneQueues,
  type RegistryPayload,
  createQueues,
  createRedisConnection,
  jobIds,
  redisKeys,
  registryPayloadSchema,
} from '@mirune/shared/queue';
import { type TestService, startTestRedis } from '@mirune/shared/testing';
import type { CaptionExtraction } from '../../adapters/captions/extract';
import { startCaptionExtractWorker } from './caption-extract';

/*
 * 字幕の取り出しのWorker（encoder）の結合テスト：本物のRedisとBullMQ。ffmpegは動かさず、取り出しの処理を差し替えて、
 * 結果の登録（register-captions）と、始めない理由（視聴中、更新の合図）、ファイルがないときの扱いを見る
 * （docs/design/caption-search.md §2.3）。
 */

let service: TestService;
let redis: Redis;
let queues: MiruneQueues;
let base: string;
let worker: Worker | null = null;
const stop = new AbortController();
const NAME = 'server';

beforeAll(async () => {
  service = await startTestRedis();
  redis = createRedisConnection(service.url);
  queues = createQueues(redis);
  base = await mkdtemp(join(tmpdir(), 'mirune-caption-worker-'));
}, 120_000);

afterEach(async () => {
  await worker?.close();
  worker = null;
  await Promise.all([
    queues.captionExtract.obliterate({ force: true }),
    queues.registry.obliterate({ force: true }),
    queues.convertUrgent.obliterate({ force: true }),
    queues.convertRing.obliterate({ force: true }),
  ]);
  await redis.flushdb();
});

afterAll(async () => {
  stop.abort();
  await queues.close();
  await redis.quit();
  await service.stop();
  await rm(base, { recursive: true, force: true });
});

const result = (over: Partial<CaptionExtraction> = {}): CaptionExtraction => ({
  outcome: 'done',
  originPts: 900_000,
  lines: [
    { startMs: 1000, text: 'こんにちは' },
    { startMs: 4500, text: 'さようなら' },
  ],
  metrics: {
    statements: 2,
    groupB: 0,
    failed: 0,
    empty: 0,
    merged: 0,
    truncated: 0,
    rubyRegions: 0,
    captionBytes: 100,
    units: 3,
    capped: false,
    elapsedMs: 5,
  },
  ...over,
});

function start(extract: () => Promise<CaptionExtraction>): void {
  worker = startCaptionExtractWorker({
    redis,
    queues,
    workerName: NAME,
    ffmpeg: '/bin/false',
    archiveRoot: base,
    log: pino({ level: 'silent' }),
    stopSignal: stop.signal,
    extract,
  });
}

async function addJob(
  file: string,
  over: Partial<CaptionExtractPayload> = {},
  attempts = 1,
): Promise<CaptionExtractPayload> {
  const payload: CaptionExtractPayload = {
    recordingId: 5,
    attempt: 2,
    mediaId: 9,
    file: { storageId: 1, path: file },
    expectedSizeBytes: 100,
    ...over,
  };
  await queues.captionExtract.add('caption-extract', payload, {
    jobId: jobIds.captionExtract(payload.recordingId, payload.attempt),
    attempts,
  });
  return payload;
}

async function registered(
  recordingId = 5,
): Promise<Extract<RegistryPayload, { kind: 'register-captions' }>> {
  const jobId = jobIds.registryCaptions(recordingId, 2);
  for (let i = 0; i < 100; i += 1) {
    const job = await queues.registry.getJob(jobId);
    if (job !== undefined) {
      const payload = registryPayloadSchema.parse(job.data);
      if (payload.kind !== 'register-captions') throw new Error('登録の種類が違う');
      return payload;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('登録の依頼が積まれなかった');
}

describe('字幕の取り出し（encoder）', () => {
  it('取り出した行を、attemptと実体を添えて登録の依頼にする', async () => {
    const file = join(base, 'a.ts');
    await writeFile(file, 'ts');
    start(() => Promise.resolve(result()));
    await addJob(file);
    expect(await registered()).toMatchObject({
      recordingId: 5,
      attempt: 2,
      mediaId: 9,
      outcome: 'done',
      originPts: 900_000,
      lines: [
        [1000, 'こんにちは'],
        [4500, 'さようなら'],
      ],
    });
  });

  it('字幕のESがない録画は、noneで登録する。行が0でも、noneや失敗にしない', async () => {
    const file = join(base, 'b.ts');
    await writeFile(file, 'ts');
    start(() => Promise.resolve(result({ outcome: 'none', lines: [] })));
    await addJob(file);
    expect(await registered()).toMatchObject({ outcome: 'none', lines: [] });
  });

  it('字幕のESはあるが行が0の録画は、doneで登録する（失敗でもnoneでもない）', async () => {
    const file = join(base, 'b2.ts');
    await writeFile(file, 'ts');
    start(() => Promise.resolve(result({ lines: [] })));
    await addJob(file, { recordingId: 6 });
    expect(await registered(6)).toMatchObject({ outcome: 'done', lines: [] });
  });

  it('ファイルがなければ、再試行せずにfailedを登録する', async () => {
    start(() => Promise.reject(new Error('呼ばれない')));
    await addJob(join(base, 'ない.ts'), {}, 3);
    expect(await registered()).toMatchObject({
      outcome: 'failed',
      error: 'ファイルがない',
      originPts: null,
      lines: [],
    });
  });

  it('置き場の外のファイルは、読まずにfailedを登録する', async () => {
    start(() => Promise.reject(new Error('呼ばれない')));
    await addJob('/etc/hostname');
    expect((await registered()).outcome).toBe('failed');
  });

  it('最後の試行も失敗したらfailedを登録する。途中の失敗は登録しない', async () => {
    const file = join(base, 'c.ts');
    await writeFile(file, 'ts');
    start(() => Promise.reject(new Error('ffmpegが落ちた')));
    await addJob(file, {}, 1);
    expect(await registered()).toMatchObject({
      outcome: 'failed',
      error: 'ffmpegが落ちた',
      metrics: { attempts: 1 },
    });
  });

  it('視聴のための変換が動いている間と、更新の合図がある間は、始めない', async () => {
    const file = join(base, 'd.ts');
    await writeFile(file, 'ts');
    let calls = 0;
    start(() => {
      calls += 1;
      return Promise.resolve(result());
    });
    await redis.set(redisKeys.workerTranscodes(NAME), '1');
    await addJob(file);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(calls).toBe(0);
    expect(await queues.captionExtract.getJobCounts('delayed')).toMatchObject({ delayed: 1 });
    expect(await queues.registry.getJob(jobIds.registryCaptions(5, 2))).toBeUndefined();
  });
});
