import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Redis } from 'ioredis';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type MiruneQueues,
  type RegistryPayload,
  type TranscribePayload,
  asrStatusSchema,
  createQueues,
  createRedisConnection,
  jobIds,
  redisKeys,
  registryPayloadSchema,
} from '@mirune/shared/queue';
import { type TestService, startTestRedis } from '@mirune/shared/testing';
import { PCM_BYTES_PER_MS } from '../../adapters/asr/audio';
import { type AsrClient, type AsrHealth, AsrError } from '../../adapters/asr/client';
import { resolveTool } from '../../adapters/toolchain';
import { type RunningTranscribe, startTranscribe } from './transcribe';

/*
 * 音声の文字起こしのジョブ（encoder）の結合テスト：本物のRedisとBullMQ、本物のffmpegで作った320秒のMPEG-TS（区切りが2つ）、
 * 偽のasr。通しで登録まで、区切りの途中で譲って続きから再開、止まる、asrが落ちている、メモリ不足、ファイルがない、
 * 状況の鍵を見る（docs/design/transcript-search.md §7.3、§7.9）。ffmpegがない環境では飛ばす。
 */

const ffmpeg = resolveTool('ffmpeg');
const ffprobe = resolveTool('ffprobe');
const encoders =
  ffmpeg === null ? '' : spawnSync(ffmpeg, ['-hide_banner', '-encoders']).stdout.toString();
const canRun = ffmpeg !== null && ffprobe !== null && encoders.includes('mpeg2video');

const CHUNK0_BYTES = 300_000 * PCM_BYTES_PER_MS;
const NAME = 'server';

const READY: AsrHealth = {
  state: 'ready',
  device: 'cuda',
  model: 'large-v3-turbo',
  computeType: 'float16',
  loaded: false,
  download: null,
};

interface FakeAsr extends AsrClient {
  transcribeCalls: number;
  unloads: number;
  fetchRetries: number;
  health_: { value: AsrHealth | Error };
  /** transcribeの前に呼ぶ（n回目）。投げればその失敗になる */
  onTranscribe?: (n: number, signal: AbortSignal | undefined) => Promise<void> | void;
}

function fakeAsr(): FakeAsr {
  const asr: FakeAsr = {
    transcribeCalls: 0,
    unloads: 0,
    fetchRetries: 0,
    health_: { value: READY },
    health: () => {
      const v = asr.health_.value;
      return v instanceof Error ? Promise.reject(v) : Promise.resolve(v);
    },
    transcribe: async (pcm, signal) => {
      asr.transcribeCalls += 1;
      await asr.onTranscribe?.(asr.transcribeCalls, signal);
      const first = pcm.length === CHUNK0_BYTES;
      return {
        elapsedMs: 5,
        segments: first
          ? [{ startMs: 1_000, endMs: 3_000, text: 'はじまりの言葉です' }]
          : [{ startMs: 20_000, endMs: 22_000, text: 'おわりの言葉です' }],
      };
    },
    yomi: (texts) => Promise.resolve([...texts]),
    ocr: () => Promise.reject(new Error('使わない')),
    judgeTelops: () => Promise.reject(new Error('使わない')),
    unload: () => {
      asr.unloads += 1;
      return Promise.resolve();
    },
    fetchModel: () => {
      asr.fetchRetries += 1;
      return Promise.resolve();
    },
  };
  return asr;
}

describe.skipIf(!canRun)('transcribe（encoderのジョブ）', () => {
  let service: TestService;
  let redis: Redis;
  let queues: MiruneQueues;
  let dir: string;
  let archive: string;
  let file: string;
  let running: RunningTranscribe | null = null;
  let stop = new AbortController();
  let seq = 0;

  beforeAll(async () => {
    service = await startTestRedis();
    redis = createRedisConnection(service.url);
    queues = createQueues(redis);
    dir = await realpath(await mkdtemp(join(tmpdir(), 'mirune-transcribe-job-')));
    archive = join(dir, 'archive');
    file = join(archive, 'a.ts');
    const run = (args: string[]) => {
      const r = spawnSync(ffmpeg ?? '', args);
      if (r.status !== 0) throw new Error(r.stderr.toString());
    };
    spawnSync('mkdir', ['-p', archive]);
    run([
      ...['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=2'],
      ...['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000'],
      ...['-t', '320', '-c:v', 'mpeg2video', '-c:a', 'aac', '-f', 'mpegts', file],
    ]);
  }, 120_000);

  afterEach(async () => {
    await running?.close();
    running = null;
    stop.abort();
    stop = new AbortController();
    await Promise.all([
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
    running = startTranscribe({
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
    });
  };

  const enqueue = async (over: Partial<TranscribePayload> = {}) => {
    const recordingId = (seq += 1);
    const payload: TranscribePayload = {
      recordingId,
      attempt: 0,
      mediaId: recordingId,
      file: { storageId: 1, path: file },
      expectedSizeBytes: 0,
      captions: null,
      ...over,
    };
    const job = await queues.transcribe.add('transcribe', payload, {
      jobId: jobIds.transcribe(payload.recordingId, payload.attempt),
    });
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

  const registered = async (kind: 'register-transcript' | 'transcript-progress') => {
    const jobs = await queues.registry.getJobs(['waiting', 'prioritized', 'delayed', 'active']);
    return jobs
      .map((j) => registryPayloadSchema.parse(j.data))
      .filter((p): p is Extract<RegistryPayload, { kind: typeof kind }> => p.kind === kind);
  };
  const waitRegistered = async (kind: 'register-transcript' | 'transcript-progress') =>
    until(async () => {
      const found = await registered(kind);
      return found.length > 0 ? found : null;
    }, `${kind}の登録`);
  const waitDelayed = (jobId: string) =>
    until(
      async () => (await queues.transcribe.getJob(jobId))?.getState().then((s) => s === 'delayed'),
      '待ちに戻る',
    );
  const pcmFiles = async () =>
    (await readdir(join(dir, 'work', 'transcribe')).catch(() => [])).filter((n) =>
      n.endsWith('.pcm'),
    );

  it('通しで、行を登録してPCMを消す', async () => {
    const asr = fakeAsr();
    start(asr);
    const { payload } = await enqueue();
    const [result] = await waitRegistered('register-transcript');
    expect(result).toMatchObject({
      recordingId: payload.recordingId,
      outcome: 'done',
      captionsAttempt: null,
    });
    if (result?.kind !== 'register-transcript') throw new Error('型');
    expect(result.lines.map(([, t]) => t)).toEqual(['はじまりの言葉です', 'おわりの言葉です']);
    expect(result.lines[0]?.[0]).toBeGreaterThanOrEqual(0);
    expect(result.metrics).toMatchObject({ dropped: 0 });
    expect(Number(result.metrics.durationMs)).toBeGreaterThan(300_000);
    expect(asr.transcribeCalls).toBe(2);
    expect(await pcmFiles()).toEqual([]);
  }, 60_000);

  it('区切りの途中で止める理由が出たら、モデルを下ろして譲り、続きから起こす（行は重ならない）', async () => {
    const asr = fakeAsr();
    // 1つ目の区切りを起こしている間に、変換が積まれる
    asr.onTranscribe = async (n) => {
      if (n === 1) await redis.set(redisKeys.convertDrain, '1');
    };
    start(asr);
    const { job, payload } = await enqueue();
    await waitDelayed(job.id ?? '');
    expect(asr.transcribeCalls).toBe(1);
    expect(asr.unloads).toBeGreaterThanOrEqual(1);
    const unloadsAtYield = asr.unloads;
    // 進みがジョブに書かれ、coordinatorにも知らせている
    const written = await queues.transcribe.getJob(job.id ?? '');
    expect(written?.data).toMatchObject({ progress: { nextChunk: 1 } });
    expect(written?.attemptsMade).toBe(0);
    const [progress] = await waitRegistered('transcript-progress');
    expect(progress).toMatchObject({ recordingId: payload.recordingId, progressMs: 300_000 });
    expect(await pcmFiles()).toHaveLength(1);
    expect(await registered('register-transcript')).toHaveLength(0);

    // 止める理由がなくなって戻ってくる
    await redis.del(redisKeys.convertDrain);
    await written?.promote();
    const [result] = await waitRegistered('register-transcript');
    if (result?.kind !== 'register-transcript') throw new Error('型');
    expect(result.lines.map(([, t]) => t)).toEqual(['はじまりの言葉です', 'おわりの言葉です']);
    expect(asr.transcribeCalls).toBe(2);
    expect(asr.unloads).toBeGreaterThanOrEqual(unloadsAtYield);
    expect(await pcmFiles()).toEqual([]);
  }, 90_000);

  it('変換が待っていたら、取ってすぐ60秒あとへ戻す（試行の回数を使わない）', async () => {
    const asr = fakeAsr();
    await queues.convert.add('convert', { stub: true } as never, { delay: 0 });
    start(asr);
    const { job } = await enqueue();
    await waitDelayed(job.id ?? '');
    expect(asr.transcribeCalls).toBe(0);
    expect((await queues.transcribe.getJob(job.id ?? ''))?.attemptsMade).toBe(0);
  }, 30_000);

  it('このマシンで変換が動いている間も始めない', async () => {
    const asr = fakeAsr();
    start(asr, { converting: () => 1 });
    const { job } = await enqueue();
    await waitDelayed(job.id ?? '');
    expect(asr.transcribeCalls).toBe(0);
  }, 30_000);

  it('asrにつながらなければ、失敗にせず戻す', async () => {
    const asr = fakeAsr();
    asr.health_.value = new AsrError('unreachable', 'つながらない');
    start(asr);
    const { job } = await enqueue();
    await waitDelayed(job.id ?? '');
    expect((await queues.transcribe.getJob(job.id ?? ''))?.attemptsMade).toBe(0);
    expect(await registered('register-transcript')).toHaveLength(0);
  }, 30_000);

  it('asrがモデルを取得中なら、失敗にせず戻す', async () => {
    const asr = fakeAsr();
    asr.health_.value = {
      ...READY,
      state: 'downloading',
      download: { doneBytes: 1, totalBytes: 2, bytesPerSec: 1 },
    };
    start(asr);
    const { job } = await enqueue();
    await waitDelayed(job.id ?? '');
    expect(asr.transcribeCalls).toBe(0);
  }, 30_000);

  it('GPUのメモリ不足は5分あとへ戻し、3回続いたらfailedを登録する', async () => {
    const asr = fakeAsr();
    asr.onTranscribe = () => {
      throw new AsrError('gpu_memory', 'メモリ不足', 503);
    };
    start(asr);
    const { job } = await enqueue();
    const id = job.id ?? '';
    for (let i = 1; i <= 2; i += 1) {
      await waitDelayed(id);
      expect(asr.transcribeCalls).toBe(i);
      const current = await queues.transcribe.getJob(id);
      expect(current?.attemptsMade).toBe(0);
      await current?.promote();
      // promoteのあと、次に取られるまで待つ
      await until(() => Promise.resolve(asr.transcribeCalls > i), `${i + 1}回目`);
    }
    const [failed] = await waitRegistered('register-transcript');
    expect(failed).toMatchObject({ outcome: 'failed', lines: [] });
    expect(asr.transcribeCalls).toBe(3);
  }, 90_000);

  it('ファイルがなければ、再試行せずにfailedを登録する', async () => {
    const asr = fakeAsr();
    start(asr);
    await enqueue({ file: { storageId: 1, path: join(archive, 'none.ts') } });
    const [failed] = await waitRegistered('register-transcript');
    expect(failed).toMatchObject({ outcome: 'failed', error: 'ファイルがない' });
    expect(asr.transcribeCalls).toBe(0);
  }, 30_000);

  it('止まるとき（SIGTERM）は、失敗にせず10秒あとへ戻し、済んだ区切りまでは残す', async () => {
    const asr = fakeAsr();
    asr.onTranscribe = async (n, signal) => {
      if (n === 2) {
        await new Promise((_, reject) => {
          signal?.addEventListener('abort', () => {
            reject(new Error('止めた'));
          });
          stop.abort();
        });
      }
    };
    start(asr);
    const { job } = await enqueue();
    await waitDelayed(job.id ?? '');
    const current = await queues.transcribe.getJob(job.id ?? '');
    expect(current?.attemptsMade).toBe(0);
    expect(current?.data).toMatchObject({ progress: { nextChunk: 1 } });
    expect(await registered('register-transcript')).toHaveLength(0);
  }, 60_000);

  it('状況の鍵に、asrの状態と、止める理由と、いま起こしている番組を書く', async () => {
    const asr = fakeAsr();
    start(asr);
    const read = async () => {
      const raw = await redis.get(redisKeys.workerAsr(NAME));
      return raw === null ? null : asrStatusSchema.parse(JSON.parse(raw));
    };
    const idle = await until(read, '鍵');
    expect(idle).toMatchObject({ configured: true, state: 'ready', device: 'cuda', blocked: null });
    expect(await redis.ttl(redisKeys.workerAsr(NAME))).toBeGreaterThan(0);

    await redis.set(redisKeys.convertDrain, '1');
    const blocked = await until(async () => {
      const s = await read();
      return s?.blocked === 'draining' ? s : null;
    }, '止める理由');
    expect(blocked.state).toBe('ready');
    await redis.del(redisKeys.convertDrain);

    // 起こしている間は、番組と進みが出る
    let during: unknown = null;
    asr.onTranscribe = async (n) => {
      if (n === 2) {
        // 状況の鍵は数秒ごとの書き直しなので、1つ目の区切りの進みが載るまで待つ
        during = await until(async () => {
          const c = (await read())?.current;
          return c?.doneMs === 300_000 ? c : null;
        }, '進みの表示');
      }
    };
    const { payload } = await enqueue();
    await waitRegistered('register-transcript');
    expect(during).toMatchObject({ recordingId: payload.recordingId, doneMs: 300_000 });
    expect((during as { totalMs: number }).totalMs).toBeGreaterThan(300_000);

    asr.health_.value = new AsrError('unreachable', 'つながらない');
    await until(async () => ((await read())?.state === 'unreachable' ? true : null), 'unreachable');
    asr.health_.value = { ...READY, state: 'error', error: 'space' };
    const failedState = await until(async () => {
      const s = await read();
      return s?.state === 'error' ? s : null;
    }, 'error');
    expect(failedState.error).toBe('space');
  }, 60_000);

  it('「もう一度取得する」の鍵があれば、asrにやり直しを頼んで鍵を消す', async () => {
    const asr = fakeAsr();
    start(asr);
    await redis.set(redisKeys.asrFetchRetry, '1', 'EX', 600);
    await until(() => Promise.resolve(asr.fetchRetries > 0 ? true : null), 'やり直しの依頼');
    expect(await redis.exists(redisKeys.asrFetchRetry)).toBe(0);
    await new Promise((r) => setTimeout(r, 400));
    expect(asr.fetchRetries).toBe(1);
  }, 30_000);

  it('asrの口がなければ、入れていないとして鍵を書き、ジョブは取らない', async () => {
    start(null);
    const status = await until(async () => {
      const raw = await redis.get(redisKeys.workerAsr(NAME));
      return raw === null ? null : asrStatusSchema.parse(JSON.parse(raw));
    }, '鍵');
    expect(status).toMatchObject({ configured: false, state: 'absent' });
    const { job } = await enqueue();
    await new Promise((r) => setTimeout(r, 300));
    expect(await queues.transcribe.getJob(job.id ?? '').then((j) => j?.getState())).toBe('waiting');
  }, 30_000);

  it('止めると、状況の鍵を消す', async () => {
    start(fakeAsr());
    await until(async () => (await redis.exists(redisKeys.workerAsr(NAME))) > 0, '鍵');
    await running?.close();
    running = null;
    expect(await redis.exists(redisKeys.workerAsr(NAME))).toBe(0);
  }, 30_000);
});
