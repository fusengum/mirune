import { spawnSync } from 'node:child_process';
import { access, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Redis } from 'ioredis';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type MiruneQueues,
  type RegistryPayload,
  type TelopOcrPayload,
  createQueues,
  createRedisConnection,
  jobIds,
  redisKeys,
  registryPayloadSchema,
  telopStatusSchema,
} from '@mirune/shared/queue';
import { type TestService, startTestRedis } from '@mirune/shared/testing';
import {
  type AsrClient,
  type AsrHealth,
  type TelopJudgeRequest,
  AsrError,
} from '../../adapters/asr/client';
import { resolveTool } from '../../adapters/toolchain';
import { type RunningTelopOcr, startTelopOcr } from './telop-ocr';

/*
 * テロップの読み取りのジョブ（encoder）の結合テスト：本物のRedisとBullMQ、本物のffmpegで作った28秒のMPEG-TS（3コマずつの区切りが3〜4つ）、
 * 偽のasr。通しで登録まで、区切りの頭で譲ってOCRを下ろし続きから再開（行が重ならない）、作業領域のファイルがなければ頭から、
 * 文字起こしが積まれたら譲る、409、SIGTERM、メモリ不足、ファイルがない、状況の鍵（docs/design/transcript-search.md §8.9）。
 * ffmpegがない環境では飛ばす。
 */

const ffmpeg = resolveTool('ffmpeg');
const ffprobe = resolveTool('ffprobe');
const encoders =
  ffmpeg === null ? '' : spawnSync(ffmpeg, ['-hide_banner', '-encoders']).stdout.toString();
const canRun = ffmpeg !== null && ffprobe !== null && encoders.includes('mpeg2video');

const NAME = 'server';
const CHUNK_FRAMES = 3;

const READY: AsrHealth = {
  state: 'ready',
  device: 'cuda',
  model: 'large-v3-turbo',
  computeType: 'float16',
  loaded: false,
  download: null,
  ocr: { state: 'ready', provider: 'cuda', loaded: false },
};

interface FakeAsr extends AsrClient {
  ocrCalls: number;
  unloads: ('asr' | 'ocr' | undefined)[];
  judged: TelopJudgeRequest[];
  health_: { value: AsrHealth | Error };
  /** ocrの前に呼ぶ（n回目）。投げればその失敗になる */
  onOcr?: (n: number, signal: AbortSignal | undefined) => Promise<void> | void;
}

function fakeAsr(): FakeAsr {
  const asr: FakeAsr = {
    ocrCalls: 0,
    unloads: [],
    judged: [],
    health_: { value: READY },
    health: () => {
      const v = asr.health_.value;
      return v instanceof Error ? Promise.reject(v) : Promise.resolve(v);
    },
    transcribe: () => Promise.reject(new Error('使わない')),
    yomi: () => Promise.reject(new Error('使わない')),
    fetchModel: () => Promise.resolve(),
    unload: (_signal, target) => {
      asr.unloads.push(target);
      return Promise.resolve();
    },
    ocr: async (_body, _opts, signal) => {
      asr.ocrCalls += 1;
      await asr.onOcr?.(asr.ocrCalls, signal);
      return {
        lines: [
          {
            t: 'テロップ',
            s: 0.9,
            q: [
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 1],
            ],
            ap: {},
            mo: { m05: null, p05: null, m3: null, p3: null },
            gm: { m05: null, p05: null, m3: null, p3: null },
          },
        ],
        elapsedMs: 2,
      };
    },
    judgeTelops: (request) => {
      asr.judged.push(request);
      return Promise.resolve({ lines: [[1500, 'テロップ']], metrics: { frames: request.frames } });
    },
  };
  return asr;
}

describe.skipIf(!canRun)('telop-ocr（encoderのジョブ）', () => {
  let service: TestService;
  let redis: Redis;
  let queues: MiruneQueues;
  let dir: string;
  let archive: string;
  let file: string;
  let running: RunningTelopOcr | null = null;
  let stop = new AbortController();
  let seq = 0;

  beforeAll(async () => {
    service = await startTestRedis();
    redis = createRedisConnection(service.url);
    queues = createQueues(redis);
    dir = await realpath(await mkdtemp(join(tmpdir(), 'mirune-telop-job-')));
    archive = join(dir, 'archive');
    file = join(archive, 'a.ts');
    spawnSync('mkdir', ['-p', archive]);
    const r = spawnSync(ffmpeg ?? '', [
      ...['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10'],
      ...['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000'],
      ...['-t', '28', '-c:v', 'mpeg2video', '-c:a', 'aac', '-f', 'mpegts', file],
    ]);
    if (r.status !== 0) throw new Error(r.stderr.toString());
  }, 120_000);

  afterEach(async () => {
    await running?.close();
    running = null;
    stop.abort();
    stop = new AbortController();
    await Promise.all([
      queues.telopOcr.obliterate({ force: true }),
      queues.transcribe.obliterate({ force: true }),
      queues.registry.obliterate({ force: true }),
      queues.convert.obliterate({ force: true }),
    ]);
    await redis.flushdb();
    await rm(join(dir, 'work'), { recursive: true, force: true });
  });

  afterAll(async () => {
    await queues.close();
    await redis.quit();
    await service.stop();
    await rm(dir, { recursive: true, force: true });
  });

  const start = (asr: AsrClient | null, over: { converting?: () => number } = {}) => {
    running = startTelopOcr({
      redis,
      queues,
      workerName: NAME,
      asr,
      ffmpeg,
      ffprobe,
      archiveRoot: archive,
      workDir: join(dir, 'work'),
      converting: over.converting ?? (() => 0),
      log: pino({ level: process.env.TEST_LOG ?? 'silent' }),
      stopSignal: stop.signal,
      statusPollMs: 100,
      chunkFrames: CHUNK_FRAMES,
    });
  };

  const enqueue = async (over: Partial<TelopOcrPayload> = {}, progress?: unknown) => {
    const recordingId = (seq += 1);
    const payload: TelopOcrPayload = {
      recordingId,
      attempt: 0,
      mediaId: recordingId,
      file: { storageId: 1, path: file },
      expectedSizeBytes: 0,
      cm: null,
      ...over,
    };
    const job = await queues.telopOcr.add(
      'telop-ocr',
      (progress === undefined ? payload : { ...payload, progress }) as TelopOcrPayload,
      { jobId: jobIds.telopOcr(payload.recordingId, payload.attempt) },
    );
    return { job, payload };
  };

  async function until<T>(read: () => Promise<T | null | false>, label: string): Promise<T> {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const v = await read();
      if (v !== null && v !== false) return v;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`時間切れ：${label}`);
  }

  const registered = async (kind: 'register-telop' | 'telop-progress') => {
    const jobs = await queues.registry.getJobs(['waiting', 'prioritized', 'delayed', 'active']);
    return jobs
      .map((j) => registryPayloadSchema.parse(j.data))
      .filter((p): p is Extract<RegistryPayload, { kind: typeof kind }> => p.kind === kind);
  };
  const waitRegistered = (kind: 'register-telop' | 'telop-progress') =>
    until(async () => {
      const found = await registered(kind);
      return found.length > 0 ? found : null;
    }, `${kind}の登録`);
  const waitDelayed = (jobId: string) =>
    until(
      async () => (await queues.telopOcr.getJob(jobId))?.getState().then((s) => s === 'delayed'),
      '待ちに戻る',
    );
  const workFileOf = (p: { recordingId: number; attempt: number }) =>
    join(dir, 'work', 'telop', `${p.recordingId}-${p.attempt}.jsonl`);
  const exists = (path: string) =>
    access(path).then(
      () => true,
      () => false,
    );

  it('通しで、行を登録して途中のファイルを消す', async () => {
    const asr = fakeAsr();
    start(asr);
    const { payload } = await enqueue();
    const [result] = await waitRegistered('register-telop');
    expect(result).toMatchObject({
      recordingId: payload.recordingId,
      outcome: 'done',
      lines: [[1500, 'テロップ']],
    });
    if (result?.kind !== 'register-telop') throw new Error('型');
    expect(result.originPts).not.toBeNull();
    expect(Number(result.metrics.durationMs)).toBeGreaterThan(27_000);
    expect(asr.judged).toHaveLength(1);
    expect(asr.judged[0]?.frames).toBe(asr.ocrCalls);
    expect(await exists(workFileOf(payload))).toBe(false);
  }, 60_000);

  it('区切りの頭で止める理由が出たら、OCRを下ろして譲り、続きから読む（行は重ならない）', async () => {
    const asr = fakeAsr();
    // 1つ目の区切りを読んでいる間に、更新の合図が出る
    asr.onOcr = async (n) => {
      if (n === 1) await redis.set(redisKeys.convertDrain, '1');
    };
    start(asr);
    const { job, payload } = await enqueue();
    await waitDelayed(job.id ?? '');
    expect(asr.ocrCalls).toBe(CHUNK_FRAMES);
    expect(asr.unloads).toContain('ocr');
    const written = await queues.telopOcr.getJob(job.id ?? '');
    expect(written?.data).toMatchObject({ progress: { nextFrame: CHUNK_FRAMES } });
    expect(written?.attemptsMade).toBe(0);
    const [progress] = await waitRegistered('telop-progress');
    expect(progress).toMatchObject({ recordingId: payload.recordingId });
    expect(await exists(workFileOf(payload))).toBe(true);
    expect(await registered('register-telop')).toHaveLength(0);

    await redis.del(redisKeys.convertDrain);
    await written?.promote();
    const [result] = await waitRegistered('register-telop');
    expect(result).toMatchObject({ outcome: 'done' });
    // 譲る前に読んだコマを読み直さない。見分けに渡す行は、コマの番号が重ならない
    const frames = asr.judged[0]?.frames ?? 0;
    expect(asr.ocrCalls).toBe(frames);
    const indexes = asr.judged[0]?.lines.map((l) => l.i) ?? [];
    expect(indexes).toEqual([...new Set(indexes)]);
    expect(indexes).toHaveLength(frames);
    expect(await exists(workFileOf(payload))).toBe(false);
  }, 90_000);

  it('作業領域のファイルがなければ、頭から読み直す', async () => {
    const asr = fakeAsr();
    start(asr);
    await enqueue({}, { nextFrame: CHUNK_FRAMES, doneMs: 9_000, gpuFailures: 0 });
    const [result] = await waitRegistered('register-telop');
    expect(result).toMatchObject({ outcome: 'done' });
    if (result?.kind !== 'register-telop') throw new Error('型');
    expect(result.metrics).toMatchObject({ restarted: true, resumedFrom: 0 });
    expect(asr.judged[0]?.frames).toBe(asr.ocrCalls);
  }, 60_000);

  it('文字起こしが待っていたら、取ってすぐ60秒あとへ戻す（試行の回数を使わない）', async () => {
    const asr = fakeAsr();
    await queues.transcribe.add('transcribe', { stub: true } as never, { delay: 600_000 });
    start(asr);
    const { job } = await enqueue();
    await waitDelayed(job.id ?? '');
    expect(asr.ocrCalls).toBe(0);
    expect((await queues.telopOcr.getJob(job.id ?? ''))?.attemptsMade).toBe(0);
  }, 30_000);

  it('読んでいる最中に文字起こしが積まれたら、区切りの頭で譲る', async () => {
    const asr = fakeAsr();
    asr.onOcr = async (n) => {
      if (n === 1) await queues.transcribe.add('transcribe', { stub: true } as never);
    };
    start(asr);
    const { job } = await enqueue();
    await waitDelayed(job.id ?? '');
    expect(asr.ocrCalls).toBe(CHUNK_FRAMES);
    expect(asr.unloads).toContain('ocr');
    expect((await queues.telopOcr.getJob(job.id ?? ''))?.attemptsMade).toBe(0);
  }, 30_000);

  it('このマシンで変換が動いている間は始めない', async () => {
    const asr = fakeAsr();
    start(asr, { converting: () => 1 });
    const { job } = await enqueue();
    await waitDelayed(job.id ?? '');
    expect(asr.ocrCalls).toBe(0);
  }, 30_000);

  it('asrにつながらない・OCRが準備中なら、失敗にせず戻す', async () => {
    const asr = fakeAsr();
    asr.health_.value = new AsrError('unreachable', 'つながらない');
    start(asr);
    const { job } = await enqueue();
    await waitDelayed(job.id ?? '');
    expect((await queues.telopOcr.getJob(job.id ?? ''))?.attemptsMade).toBe(0);

    asr.health_.value = {
      ...READY,
      ocr: { state: 'downloading', provider: 'cuda', loaded: false },
    };
    const { job: second } = await enqueue();
    await waitDelayed(second.id ?? '');
    expect(asr.ocrCalls).toBe(0);
    expect(await registered('register-telop')).toHaveLength(0);
  }, 30_000);

  it('文字起こしのモデルが載っていてOCRが409なら、失敗にせず戻す', async () => {
    const asr = fakeAsr();
    asr.onOcr = () => {
      throw new AsrError('busy', '409', 409);
    };
    start(asr);
    const { job } = await enqueue();
    await waitDelayed(job.id ?? '');
    expect((await queues.telopOcr.getJob(job.id ?? ''))?.attemptsMade).toBe(0);
    expect(await registered('register-telop')).toHaveLength(0);
  }, 30_000);

  it('GPUのメモリ不足は5分あとへ戻し、3回続いたらfailedを登録する', async () => {
    const asr = fakeAsr();
    asr.onOcr = () => {
      throw new AsrError('gpu_memory', 'メモリ不足', 503);
    };
    start(asr);
    const { job, payload } = await enqueue();
    const id = job.id ?? '';
    for (let i = 1; i <= 2; i += 1) {
      await waitDelayed(id);
      expect(asr.ocrCalls).toBe(i);
      const current = await queues.telopOcr.getJob(id);
      expect(current?.attemptsMade).toBe(0);
      await current?.promote();
      await until(() => Promise.resolve(asr.ocrCalls > i), `${i + 1}回目`);
    }
    const [failed] = await waitRegistered('register-telop');
    expect(failed).toMatchObject({ outcome: 'failed', lines: [] });
    expect(asr.ocrCalls).toBe(3);
    expect(await exists(workFileOf(payload))).toBe(false);
  }, 90_000);

  it('ファイルがなければ、再試行せずにfailedを登録する', async () => {
    const asr = fakeAsr();
    start(asr);
    await enqueue({ file: { storageId: 1, path: join(archive, 'none.ts') } });
    const [failed] = await waitRegistered('register-telop');
    expect(failed).toMatchObject({ outcome: 'failed', error: 'ファイルがない' });
    expect(asr.ocrCalls).toBe(0);
  }, 30_000);

  it('止まるとき（SIGTERM）は、失敗にせず10秒あとへ戻し、済んだ区切りまでは残す', async () => {
    const asr = fakeAsr();
    asr.onOcr = async (n, signal) => {
      if (n === CHUNK_FRAMES + 1) {
        await new Promise((_, reject) => {
          signal?.addEventListener('abort', () => {
            reject(new Error('止めた'));
          });
          stop.abort();
        });
      }
    };
    start(asr);
    const { job, payload } = await enqueue();
    await waitDelayed(job.id ?? '');
    const current = await queues.telopOcr.getJob(job.id ?? '');
    expect(current?.attemptsMade).toBe(0);
    expect(current?.data).toMatchObject({ progress: { nextFrame: CHUNK_FRAMES } });
    expect(await exists(workFileOf(payload))).toBe(true);
    expect(await registered('register-telop')).toHaveLength(0);
  }, 60_000);

  it('状況の鍵に、OCRの状態と、止める理由と、いま読んでいる番組を書く。止めると消す', async () => {
    const asr = fakeAsr();
    start(asr);
    const read = async () => {
      const raw = await redis.get(redisKeys.workerTelop(NAME));
      return raw === null ? null : telopStatusSchema.parse(JSON.parse(raw));
    };
    const idle = await until(read, '鍵');
    expect(idle).toMatchObject({
      state: 'ready',
      provider: 'cuda',
      error: null,
      blocked: null,
      current: null,
    });
    // OCRのファイルの取得の失敗は、種類を鍵に書く（設定の画面が理由の文にする）
    asr.health_.value = {
      ...READY,
      ocr: { state: 'error', provider: 'cuda', loaded: false, error: 'network' },
    };
    await until(async () => ((await read())?.error === 'network' ? true : null), '取得の失敗');
    asr.health_.value = READY;
    expect(await redis.ttl(redisKeys.workerTelop(NAME))).toBeGreaterThan(0);

    await queues.transcribe.add('transcribe', { stub: true } as never, { delay: 600_000 });
    await until(
      async () => ((await read())?.blocked === 'transcribing' ? true : null),
      '止める理由',
    );
    await queues.transcribe.obliterate({ force: true });

    // 読んでいる間は、番組と進みが出る
    let during: unknown = null;
    asr.onOcr = async (n) => {
      if (n === CHUNK_FRAMES + 1) {
        during = await until(async () => {
          const c = (await read())?.current;
          return c !== null && c !== undefined && c.doneMs > 0 ? c : null;
        }, '進みの表示');
      }
    };
    const { payload } = await enqueue();
    await waitRegistered('register-telop');
    expect(during).toMatchObject({ recordingId: payload.recordingId });
    expect((during as { totalMs: number }).totalMs).toBeGreaterThan(27_000);

    asr.health_.value = new AsrError('unreachable', 'つながらない');
    await until(async () => ((await read())?.state === 'unreachable' ? true : null), 'unreachable');
    // 古いasr（ocrの欄がない）は受けられない
    asr.health_.value = { ...READY, ocr: undefined };
    await until(async () => ((await read())?.state === 'absent' ? true : null), 'absent');

    await running?.close();
    running = null;
    expect(await redis.exists(redisKeys.workerTelop(NAME))).toBe(0);
  }, 60_000);

  it('asrの口がなければ、入れていないとして鍵を書き、ジョブは取らない', async () => {
    start(null);
    const status = await until(async () => {
      const raw = await redis.get(redisKeys.workerTelop(NAME));
      return raw === null ? null : telopStatusSchema.parse(JSON.parse(raw));
    }, '鍵');
    expect(status.state).toBe('absent');
    const { job } = await enqueue();
    await new Promise((r) => setTimeout(r, 300));
    expect(await queues.telopOcr.getJob(job.id ?? '').then((j) => j?.getState())).toBe('waiting');
  }, 30_000);
});
