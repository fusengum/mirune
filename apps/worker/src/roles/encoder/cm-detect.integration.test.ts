import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Redis } from 'ioredis';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type CmDetectPayload,
  type ConvertPayload,
  type MiruneQueues,
  createQueues,
  createRedisConnection,
  jobIds,
  redisKeys,
} from '@mirune/shared/queue';
import { type TestService, startTestRedis } from '@mirune/shared/testing';
import { jstHourOf } from '@mirune/shared/domain';
import type { CmSourceStore } from '../../jobs/cm/shared-source';
import { type CmDetectWorker, startCmDetectWorker } from './cm-detect';

/*
 * 番組ごとの検出のWorker（encoder）の結合テスト：本物のRedisとBullMQ。道具までは行かず、
 * 同時に調べる数（変換の順番待ち・視聴で変わる。cm-detection.md §4.22の9）と、録画データの置き場による先送り
 * （同じ番組の変換を待つ、別のマシンに任せる。docs/design/cm-detection.md §4.22の7・8）を見る。
 */

let service: TestService;
let redis: Redis;
let queues: MiruneQueues;
let base: string;
let running: CmDetectWorker | null = null;
const stop = new AbortController();
const NAME = 'server';

beforeAll(async () => {
  service = await startTestRedis();
  redis = createRedisConnection(service.url);
  queues = createQueues(redis);
  base = await mkdtemp(join(tmpdir(), 'mirune-cm-detect-worker-'));
}, 120_000);

afterEach(async () => {
  await running?.close();
  running = null;
  await Promise.all([
    queues.cmDetect.obliterate({ force: true }),
    queues.convert.obliterate({ force: true }),
    queues.convertUrgent.obliterate({ force: true }),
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

function start(): CmDetectWorker {
  const log = pino({ level: 'silent' });
  const sources: CmSourceStore = { workDir: join(base, 'work'), worker: NAME, redis, log };
  running = startCmDetectWorker({
    redis,
    queues,
    workerName: NAME,
    ffprobe: 'ffprobe',
    cm: {
      dtvindex: '/nonexistent',
      chapterExe: '/nonexistent',
      logoframe: '/nonexistent',
      joinLogoScp: '/nonexistent',
      jlDir: '/nonexistent',
    },
    config: { workDir: join(base, 'work'), logDir: join(base, 'logs'), archiveRoot: base },
    log,
    stopSignal: stop.signal,
    sources,
    pollMs: 50,
  });
  return running;
}

async function until<T>(check: () => Promise<T | null> | T | null, what: string): Promise<T> {
  const limit = Date.now() + 15_000;
  for (;;) {
    const value = await check();
    if (value !== null) return value;
    if (Date.now() > limit) throw new Error(`待っても起きなかった：${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const settings = (cmDetectConcurrency?: number) =>
  redis.hset(redisKeys.workerSettings(NAME), {
    encodeBackend: 'auto',
    streamBackend: 'auto',
    concurrency: '1',
    windowStart: '',
    windowEnd: '',
    ...(cmDetectConcurrency === undefined
      ? {}
      : { cmDetectConcurrency: String(cmDetectConcurrency) }),
  });

const detect = (analysisId: number, over: Partial<CmDetectPayload> = {}): CmDetectPayload => ({
  analysisId,
  attempt: 0,
  // 試験では録画の番号を記録の番号と同じにする
  recordingId: 1_794_200_000 + analysisId,
  recorder: 'ch_1',
  recordId: 1_794_200_000 + analysisId,
  programId: null,
  channelId: 3,
  serviceId: 211,
  mirakcABaseUrl: 'http://mirakc-a:40772',
  expectedSizeBytes: 1000,
  expectedDurationMs: 60_000,
  overwriteAtMs: Date.now() + 24 * 3_600_000,
  logo: { id: 9, sha256: '0'.repeat(64), frameWidth: 1440, frameHeight: 1080 },
  ...over,
});

const convertPayload = (mediaId: number) =>
  ({ mediaId, programId: 1, recorder: 'ch_1', recordId: 1 }) as unknown as ConvertPayload;

const slotsOf = async () => Number(await redis.get(redisKeys.workerCmDetect(NAME)));

describe('同時に調べる数（§4.22の9）', () => {
  it('空いていれば設定の数まで、変換の順番待ちがあれば1本、視聴のための変換が動いていれば0（止める）', async () => {
    await settings(2);
    const { worker } = start();
    await until(() => (worker.concurrency === 2 ? true : null), '2本にする');
    expect(await slotsOf()).toBe(2);

    // 変換の順番待ち（急ぎでないもの）
    await queues.convert.add('convert', convertPayload(1), { jobId: jobIds.convert(1) });
    await until(() => (worker.concurrency === 1 ? true : null), '1本に戻す');
    expect(await slotsOf()).toBe(1);
    expect(worker.isPaused()).toBe(false);

    // 視聴のための変換
    await redis.set(redisKeys.workerTranscodes(NAME), '1');
    await until(async () => ((await slotsOf()) === 0 ? true : null), '取らない');
    await until(() => (worker.isPaused() ? true : null), '止める');

    // どちらもなくなれば2本に戻る
    await redis.del(redisKeys.workerTranscodes(NAME));
    await queues.convert.obliterate({ force: true });
    await until(() => (worker.concurrency === 2 && !worker.isPaused() ? true : null), '戻す');
  });

  it('変換を行う時間帯の外では、受け付けている数を0と書く（ほかのマシンを待たせない）。中なら数', async () => {
    const hour = jstHourOf(new Date());
    const setWindow = (start: number, end: number) =>
      redis.hset(redisKeys.workerSettings(NAME), {
        encodeBackend: 'auto',
        streamBackend: 'auto',
        concurrency: '1',
        windowStart: String(start),
        windowEnd: String(end),
        cmDetectConcurrency: '2',
      });
    // いまの時を含まない時間帯
    await setWindow((hour + 2) % 24, (hour + 4) % 24);
    const { worker } = start();
    await until(
      async () => ((await redis.get(redisKeys.workerCmDetect(NAME))) === '0' ? true : null),
      '時間帯の外は0',
    );
    // 取りにいくのはやめない（上書きの近い番組は時間帯の外でも動かす）。同時の数も変えない
    expect(worker.isPaused()).toBe(false);

    // いまの時を含む時間帯にすると、受け付けている数に戻る
    await setWindow((hour + 23) % 24, (hour + 2) % 24);
    await until(async () => ((await slotsOf()) === 2 ? true : null), '時間帯の中は数');
  });

  it('設定がなければ既定の1本、2にしていれば空いているとき2本', async () => {
    await settings();
    const first = start();
    await until(async () => ((await slotsOf()) === 1 ? true : null), '既定');
    expect(first.worker.concurrency).toBe(1);
    await first.close();
    running = null;
    await settings(2);
    const second = start();
    await until(() => (second.worker.concurrency === 2 ? true : null), '2本');
  });
});

describe('録画データの置き場による先送り（§4.22の7・8）', () => {
  const stateOf = async (analysisId: number) =>
    (await queues.cmDetect.getJob(jobIds.cmDetect(analysisId, 0)))?.getState();

  it('同じ番組の変換が待ち・実行中なら、後に回して変換が残す録画データを待つ', async () => {
    await settings(2);
    await queues.convert.add('convert', convertPayload(77), { jobId: jobIds.convert(77) });
    start();
    await queues.cmDetect.add('cm-detect', detect(1, { convertMediaId: 77 }), {
      jobId: jobIds.cmDetect(1, 0),
    });
    await until(async () => ((await stateOf(1)) === 'delayed' ? true : null), '後に回す');
    expect(await queues.registry.count()).toBe(0);
  });

  it('上書きまで6時間を切った番組は、変換を待たずに調べる', async () => {
    await settings(2);
    await queues.convert.add('convert', convertPayload(78), { jobId: jobIds.convert(78) });
    start();
    // 上書きが30分より近いので、道具に行く前に「上書きされた」で終わる（待たなかったことが分かる）
    await queues.cmDetect.add(
      'cm-detect',
      detect(2, { convertMediaId: 78, overwriteAtMs: Date.now() + 10 * 60_000 }),
      { jobId: jobIds.cmDetect(2, 0) },
    );
    await until(async () => ((await stateOf(2)) === 'completed' ? true : null), '調べる');
    const [registered] = await queues.registry.getJobs(['waiting', 'prioritized']);
    expect(registered?.data).toMatchObject({
      kind: 'register-cm-segments',
      analysisId: 2,
      outcome: 'skipped',
      skipReason: 'overwritten',
    });
  });

  it('別のマシンが録画データを持ち、そのマシンが受け付けていれば任せる。受け付けていなければ自分で調べる', async () => {
    await settings(2);
    const record = (recordId: number) =>
      JSON.stringify({
        worker: 'enc2',
        recordingId: recordId,
        recorder: 'ch_1',
        recordId,
        sizeBytes: 1000,
        startTimeMs: 0,
        keptAtMs: Date.now(),
      });
    await redis.set(redisKeys.cmSource(1_794_200_003), record(1_794_200_003));
    await redis.set(redisKeys.workerCmDetect('enc2'), '1');
    start();
    await queues.cmDetect.add('cm-detect', detect(3), { jobId: jobIds.cmDetect(3, 0) });
    await until(async () => ((await stateOf(3)) === 'delayed' ? true : null), '任せる');

    // 受け付けていない（視聴中など、0）マシンには任せない。道具に行く前に終わる形で確かめる
    await redis.set(redisKeys.workerCmDetect('enc2'), '0');
    await redis.set(redisKeys.cmSource(1_794_200_004), record(1_794_200_004));
    await queues.cmDetect.add(
      'cm-detect',
      detect(4, { overwriteAtMs: Date.now() + 6 * 3_600_000 + 60_000 }),
      { jobId: jobIds.cmDetect(4, 0) },
    );
    // ロゴのデータがないので失敗（再試行）になる＝任せずに始めた
    await until(async () => {
      const job = await queues.cmDetect.getJob(jobIds.cmDetect(4, 0));
      return job !== undefined && job.attemptsMade > 0 ? true : null;
    }, '自分で始める');
  });
});
