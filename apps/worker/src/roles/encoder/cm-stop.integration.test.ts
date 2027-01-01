import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type CmDetectPayload,
  type CmLogoPayload,
  type MiruneQueues,
  createQueues,
  createRedisConnection,
  jobIds,
  redisKeys,
} from '@mirune/shared/queue';
import { type TestService, startTestRedis } from '@mirune/shared/testing';
import { CM_KILL_GRACE_MS } from '../../adapters/cm/priority';
import { resolveTool } from '../../adapters/toolchain';
import { CM_SOURCE_FILE, type CmSourceStore } from '../../jobs/cm/shared-source';
import { MockMirakc } from '../../testing/mock-mirakc';
import { type CmDetectWorker, startCmDetectWorker } from './cm-detect';
import { startCmLogoWorker } from './cm-logo';

/*
 * workerが止まるとき（更新の入れ替えなど）のCMのジョブの扱い（docs/design/cm-detection.md §4.7、§10）。本物のRedisと
 * BullMQ、本物のffmpeg・ffprobe（合成の録画）と偽のCMの道具（testing/fake-cm-bin）。更新のコマンドはCMの解析の終わりを
 * 待たないので、止まる合図で道具を止め、ジョブを失敗にせず待ちに戻す（試行の回数を使わない）。次の試行は、作業領域に
 * 残った録画データを取り出し直さずに使う。ffmpegがない環境では飛ばす。
 */

const ffmpeg = resolveTool('ffmpeg');
const ffprobe = resolveTool('ffprobe');
const encoders =
  ffmpeg === null ? '' : spawnSync(ffmpeg, ['-hide_banner', '-encoders']).stdout.toString();
const canRun = ffmpeg !== null && ffprobe !== null && encoders.includes('mpeg2video');
const fakeBin = fileURLToPath(new URL('../../testing/fake-cm-bin', import.meta.url));
const fakeTool = fileURLToPath(new URL('../../testing/fake-cm-tool.mjs', import.meta.url));

const NAME = 'server';
const RECORDER = 'ch_1';
const ID = 1_794_300_000;
const SECONDS = 10;
const LGD = Buffer.from('<logo data file ver0.1>fake');
/** Dockerがコンテナを止める猶予（既定10秒）。この間にジョブを待ちに戻せること */
const DOCKER_STOP_GRACE_MS = 10_000;

let service: TestService;
let redis: Redis;
let queues: MiruneQueues;
let base: string;
let tsSize: number;
const mock = new MockMirakc();
let baseUrl: string;
const savedEnv = { ...process.env };
const closers: (() => Promise<void>)[] = [];

beforeAll(async () => {
  if (!canRun) return;
  service = await startTestRedis();
  redis = createRedisConnection(service.url);
  queues = createQueues(redis);
  base = realpathSync(await mkdtemp(join(tmpdir(), 'mirune-cm-stop-')));
  await mkdir(join(base, 'logs', 'jobs'), { recursive: true });
  await mkdir(join(base, 'work'), { recursive: true });
  await mkdir(join(base, 'archive', 'storage'), { recursive: true });
  const ts = join(base, 'src.ts');
  const made = spawnSync(
    ffmpeg,
    [
      ...['-v', 'error', '-y'],
      ...['-f', 'lavfi', '-i', `testsrc=size=640x360:rate=30000/1001:duration=${SECONDS}`],
      ...['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${SECONDS}`],
      ...['-c:v', 'mpeg2video', '-g', '15', '-b:v', '1M', '-c:a', 'mp2', '-f', 'mpegts', ts],
    ],
    { encoding: 'utf8' },
  );
  if (made.status !== 0) throw new Error(made.stderr);
  const data = await readFile(ts);
  tsSize = data.length;
  const program = { eventId: 1, serviceId: 211, networkId: 4, duration: SECONDS * 1000 };
  mock.addRecorder({
    name: RECORDER,
    serviceId: 211,
    networkId: 4,
    mirakcServiceId: 400211,
    records: [ID, ID + 1].map((id) => ({
      id,
      startTime: id * 1000,
      duration: SECONDS * 1000,
      size: tsSize,
      recording: false,
      program: { ...program, id, startAt: id * 1000, name: '合成' },
    })),
  });
  mock.streams.set(`${RECORDER}/${ID}`, data);
  mock.streams.set(`${RECORDER}/${ID + 1}`, data);
  baseUrl = await mock.start();
  // ロゴの解析のffmpegの代わり（止められるまで終わらない）。偽の道具は呼ばれた名前で動きを決める
  await mkdir(join(base, 'bin'), { recursive: true });
  await writeFile(
    join(base, 'bin', 'ffmpeg'),
    `#!/usr/bin/env node\nawait import(${JSON.stringify(pathToFileURL(fakeTool).href)});\n`,
  );
  await chmod(join(base, 'bin', 'ffmpeg'), 0o755);
}, 180_000);

afterEach(async () => {
  if (!canRun) return;
  while (closers.length > 0) await closers.pop()?.();
  process.env = { ...savedEnv };
  await Promise.all([
    queues.cmDetect.obliterate({ force: true }),
    queues.cmLogo.obliterate({ force: true }),
    queues.registry.obliterate({ force: true }),
  ]);
  await redis.flushdb();
  await rm(join(base, 'work'), { recursive: true, force: true });
  await mkdir(join(base, 'work'), { recursive: true });
});

afterAll(async () => {
  process.env = savedEnv;
  if (!canRun) return;
  await queues.close();
  await redis.quit();
  await mock.stop();
  await service.stop();
  await rm(base, { recursive: true, force: true });
});

async function until<T>(check: () => Promise<T | null> | T | null, what: string): Promise<T> {
  const limit = Date.now() + 30_000;
  for (;;) {
    const value = await check();
    if (value !== null) return value;
    if (Date.now() > limit) throw new Error(`待っても起きなかった：${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** プロセスが生きているか（終わって刈り取られていればfalse） */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 止められるまで終わらない道具を動かす。道具が始まったらプロセスの番号を返す */
function hang(tool: string, ignoreTerm: boolean): () => Promise<number> {
  const pidFile = join(base, `${tool}-${Date.now()}.pid`);
  process.env.FAKE_CM_HANG = tool;
  process.env.FAKE_CM_PID = pidFile;
  if (ignoreTerm) process.env.FAKE_CM_IGNORE_TERM = '1';
  return () =>
    until(async () => {
      const text = await readFile(pidFile, 'utf8').catch(() => '');
      return text === '' ? null : Number(text);
    }, `${tool}が始まる`);
}

function stopHanging(): void {
  delete process.env.FAKE_CM_HANG;
  delete process.env.FAKE_CM_PID;
  delete process.env.FAKE_CM_IGNORE_TERM;
}

const cm = () => ({
  dtvindex: join(fakeBin, 'dtvindex'),
  chapterExe: join(fakeBin, 'chapter_exe'),
  logoframe: join(fakeBin, 'logoframe'),
  joinLogoScp: join(fakeBin, 'join_logo_scp'),
  jlDir: base,
});

function startDetect(stop: AbortController): CmDetectWorker {
  const log = pino({ level: 'silent' });
  const sources: CmSourceStore = { workDir: join(base, 'work'), worker: NAME, redis, log };
  const running = startCmDetectWorker({
    redis,
    queues,
    workerName: NAME,
    ffprobe: ffprobe ?? 'ffprobe',
    cm: cm(),
    config: { workDir: join(base, 'work'), logDir: join(base, 'logs'), archiveRoot: base },
    log,
    stopSignal: stop.signal,
    sources,
    pollMs: 50,
  });
  closers.push(async () => {
    stop.abort();
    await running.close();
  });
  return running;
}

const detectPayload = (analysisId: number): CmDetectPayload => ({
  analysisId,
  attempt: 0,
  // 試験では録画の番号を記録の番号と同じにする
  recordingId: ID,
  recorder: RECORDER,
  recordId: ID,
  programId: null,
  channelId: 3,
  serviceId: 211,
  mirakcABaseUrl: baseUrl,
  expectedSizeBytes: tsSize,
  expectedDurationMs: SECONDS * 1000,
  overwriteAtMs: Date.now() + 24 * 3_600_000,
  logo: {
    id: 9,
    sha256: createHash('sha256').update(LGD).digest('hex'),
    frameWidth: 640,
    frameHeight: 360,
  },
});

const registeredSegments = async () =>
  (await queues.registry.getJobs(['waiting', 'prioritized', 'delayed'])).filter(
    (job) => job.data.kind === 'register-cm-segments',
  );

describe.skipIf(!canRun)('番組ごとの検出：workerの停止', () => {
  it('止める合図で道具を止め、ジョブを失敗にせず待ちに戻す。次の試行は残った録画データを使う', async () => {
    await redis.set(redisKeys.cmLogoLgd(9), LGD);
    const started = hang('logoframe', true);
    const stop = new AbortController();
    const first = startDetect(stop);
    const id = jobIds.cmDetect(21, 0);
    await queues.cmDetect.add('cm-detect', detectPayload(21), { jobId: id });
    const pid = await started();
    expect(mock.streamRequests).toBe(1);

    // 止める合図（SIGTERM）。道具はSIGTERMを聞かないが、CMの道具の猶予でSIGKILLになる
    const stoppedAt = Date.now();
    stop.abort();
    await first.close();
    closers.pop();
    const elapsed = Date.now() - stoppedAt;
    expect(elapsed).toBeLessThan(DOCKER_STOP_GRACE_MS - 3_000);
    expect(elapsed).toBeGreaterThanOrEqual(CM_KILL_GRACE_MS - 200);
    expect(alive(pid)).toBe(false);

    const job = await queues.cmDetect.getJob(id);
    expect(await job?.getState()).toBe('delayed');
    // 試行の回数を使わず、止まったジョブ（stalled）にも数えない
    expect(job?.attemptsMade).toBe(0);
    expect(job?.stalledCounter).toBe(0);
    expect(await registeredSegments()).toEqual([]);
    // 取り出した録画データは、印つきで作業領域に残る
    const workDir = join(base, 'work', 'cm-detect-21');
    expect((await stat(join(workDir, CM_SOURCE_FILE))).size).toBe(tsSize);
    expect(JSON.parse(await readFile(join(workDir, 'source.json'), 'utf8'))).toMatchObject({
      recordId: ID,
      sizeBytes: tsSize,
    });

    // 新しいworker（入れ替えのあと）。取り出し直さずに使う
    stopHanging();
    startDetect(new AbortController());
    await job?.promote();
    const [registered] = await until(async () => {
      const found = await registeredSegments();
      return found.length > 0 ? found : null;
    }, '調べ終える');
    expect(registered?.data).toMatchObject({
      kind: 'register-cm-segments',
      analysisId: 21,
      outcome: 'done',
      metrics: { source: 'own' },
    });
    expect(mock.streamRequests).toBe(1);
    const done = await queues.cmDetect.getJob(id);
    expect(await done?.getState()).toBe('completed');
    expect(done?.attemptsMade).toBe(1);
    await expect(stat(workDir)).rejects.toThrow();
  }, 120_000);
});

describe.skipIf(!canRun)('ロゴの解析：workerの停止', () => {
  const scan = (logoId: number): CmLogoPayload => ({
    kind: 'logo-scan',
    logoId,
    channelId: 3,
    serviceId: 211,
    attempt: 1,
    mirakcABaseUrl: baseUrl,
    targetStorage: { id: 1, path: join(base, 'archive', 'storage') },
    source: {
      recorder: RECORDER,
      recordId: ID + 1,
      programId: null,
      expectedSizeBytes: tsSize,
      durationMs: SECONDS * 1000,
    },
    frame: { width: 1440, height: 1080 },
    rect: { x: 1200, y: 40, w: 120, h: 60 },
  });

  function startLogo(stop: AbortController): Worker<CmLogoPayload> {
    const worker = startCmLogoWorker({
      redis,
      queues,
      workerName: NAME,
      ffmpeg: join(base, 'bin', 'ffmpeg'),
      ffprobe: ffprobe ?? 'ffprobe',
      cm: cm(),
      config: {
        workDir: join(base, 'work'),
        logDir: join(base, 'logs'),
        archiveRoot: join(base, 'archive'),
        ringRoot: join(base, 'ring'),
      },
      log: pino({ level: 'silent' }),
      stopSignal: stop.signal,
      cancelPollMs: 50,
    });
    closers.push(async () => {
      stop.abort();
      await worker.close();
    });
    return worker;
  }

  it('止める合図で道具を止め、失敗を登録せず待ちに戻す。やり直すときは前の進み具合を消す', async () => {
    const started = hang('ffmpeg', false);
    const stop = new AbortController();
    const first = startLogo(stop);
    const id = jobIds.cmLogo(31, 'logo-scan', 1);
    await queues.cmLogo.add('logo-scan', scan(31), { jobId: id });
    const pid = await started();

    stop.abort();
    await first.close();
    closers.pop();
    expect(alive(pid)).toBe(false);
    const job = await queues.cmLogo.getJob(id);
    expect(await job?.getState()).toBe('delayed');
    expect(job?.attemptsMade).toBe(0);
    // 待ちの状態に進み具合が残る（画面はこれを「中断した」と読む。cm-skip-flow.tsのprogressView）
    expect(job?.progress).toMatchObject({ kind: 'logo-scan', worker: NAME });
    expect(await queues.registry.count()).toBe(0);
    // このMirune全体の鍵も外れている
    expect(await redis.exists(redisKeys.cmLogoLock)).toBe(0);

    // やり直す。前の試行の割合は、始めるときに消える
    await job?.updateProgress({ kind: 'logo-scan', percent: 77, etaSec: 30 });
    const again = hang('ffmpeg', false);
    startLogo(new AbortController());
    await job?.promote();
    await again();
    const restarted = await queues.cmLogo.getJob(id);
    expect(await restarted?.getState()).toBe('active');
    expect(restarted?.progress).not.toMatchObject({ percent: 77 });
    expect(restarted?.progress).toMatchObject({ kind: 'logo-scan', worker: NAME });
  }, 120_000);
});
