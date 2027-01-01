import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CM_COPY_UNREADABLE_ERROR } from '@mirune/shared/domain';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type CmDetectPayload,
  type RegistryPayload,
  jobIds,
  redisKeys,
} from '@mirune/shared/queue';
import { findLowPriorityTools } from '../../adapters/cm/priority';
import { readFirstVideoPts } from '../../adapters/playback/ts-time';
import { resolveTool } from '../../adapters/toolchain';
import { MockMirakc } from '../../testing/mock-mirakc';
import { type CmDetectDeps, runCmDetect } from './cm-detect';
import {
  CM_SOURCE_FILE,
  type CmSourceStore,
  cmSourceKey,
  cmSourceRoot,
  hasCmSource,
  keepCmSource,
} from './shared-source';

/*
 * 番組ごとの検出（cm-detect）を、本物のffmpeg・ffprobe（合成の録画、原点の読み取り）と偽のCMの道具
 * （testing/fake-cm-bin）で通す。録画はffmpegで合成した2分のMPEG-2。偽の道具は、40〜70秒（フレーム1199〜2097）を
 * CMとして返す。本物の道具での通しは cm-e2e.integration.test.ts（workerのイメージの中）で行う。ffmpegがない環境では飛ばす。
 */

const ffmpeg = resolveTool('ffmpeg');
const ffprobe = resolveTool('ffprobe');
const encoders =
  ffmpeg === null ? '' : spawnSync(ffmpeg, ['-hide_banner', '-encoders']).stdout.toString();
const canRun = ffmpeg !== null && ffprobe !== null && encoders.includes('mpeg2video');
const fakeBin = fileURLToPath(new URL('../../testing/fake-cm-bin', import.meta.url));

const RECORDER = 'ch_1';
const ID = 1_794_200_000;
const GONE = 1_794_200_500;
const SECONDS = 120;
const LGD = Buffer.from('<logo data file ver0.1>fake');

let base: string;
let archive: string;
let tsSize: number;
let firstVideoPts: number;
let startPts: number;
const mock = new MockMirakc();
let baseUrl: string;
const registered: RegistryPayload[] = [];
const redisStore = new Map<string, Buffer>();
const savedEnv = { ...process.env };
let clock = 0;

function deps(): CmDetectDeps {
  return {
    ffprobe: ffprobe ?? 'ffprobe',
    cm: {
      dtvindex: join(fakeBin, 'dtvindex'),
      chapterExe: join(fakeBin, 'chapter_exe'),
      logoframe: join(fakeBin, 'logoframe'),
      joinLogoScp: join(fakeBin, 'join_logo_scp'),
      jlDir: base,
    },
    priority: findLowPriorityTools(),
    registry: {
      add: (_name: string, data: RegistryPayload) => {
        registered.push(data);
        return Promise.resolve({} as never);
      },
    } as CmDetectDeps['registry'],
    redis: { getBuffer: (key: string) => Promise.resolve(redisStore.get(key) ?? null) },
    config: { workDir: join(base, 'work'), logDir: join(base, 'logs'), archiveRoot: archive },
    log: pino({ level: 'silent' }),
    signal: new AbortController().signal,
    now: () => clock,
  };
}

const payload = (over: Partial<CmDetectPayload> = {}): CmDetectPayload => ({
  analysisId: 11,
  attempt: 2,
  // 試験では録画の番号を記録の番号と同じにする
  recordingId: ID,
  recorder: RECORDER,
  recordId: ID,
  programId: 1,
  channelId: 3,
  serviceId: 211,
  mirakcABaseUrl: baseUrl,
  expectedSizeBytes: tsSize,
  expectedDurationMs: SECONDS * 1000,
  overwriteAtMs: clock + 24 * 3_600_000,
  logo: {
    id: 9,
    sha256: createHash('sha256').update(LGD).digest('hex'),
    frameWidth: 640,
    frameHeight: 360,
  },
  ...over,
});

const job = { id: 'detect', updateProgress: () => Promise.resolve() };

const last = () => {
  const body = registered.at(-1);
  if (body?.kind !== 'register-cm-segments') throw new Error('登録がない');
  return body;
};

beforeAll(async () => {
  if (!canRun) return;
  base = realpathSync(await mkdtemp(join(tmpdir(), 'mirune-cm-detect-')));
  archive = join(base, 'archive');
  await mkdir(join(base, 'logs', 'jobs'), { recursive: true });
  await mkdir(join(base, 'work'), { recursive: true });
  await mkdir(join(archive, 'server1'), { recursive: true });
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
  // 変換済みのつもりのファイル（同じものを保存先に置く）
  await copyFile(ts, join(archive, 'server1', 'converted.ts'));
  const data = await readFile(ts);
  tsSize = data.length;
  firstVideoPts = readFirstVideoPts(data.subarray(0, 2 * 1024 * 1024)) ?? 0;
  const probed = spawnSync(
    ffprobe,
    ['-v', 'error', '-show_entries', 'format=start_time', '-of', 'csv=p=0', ts],
    { encoding: 'utf8' },
  );
  startPts = Math.round(Number(probed.stdout.trim()) * 90_000);
  const record = {
    id: ID,
    startTime: ID * 1000,
    duration: SECONDS * 1000,
    size: tsSize,
    recording: false,
    program: {
      id: 1,
      eventId: 1,
      serviceId: 211,
      networkId: 4,
      startAt: ID * 1000,
      duration: SECONDS * 1000,
      name: '合成',
    },
  };
  mock.addRecorder({
    name: RECORDER,
    serviceId: 211,
    networkId: 4,
    mirakcServiceId: 400211,
    records: [record],
  });
  mock.streams.set(`${RECORDER}/${ID}`, data);
  baseUrl = await mock.start();
  redisStore.set(redisKeys.cmLogoLgd(9), LGD);
}, 120_000);

afterEach(() => {
  registered.length = 0;
  process.env = { ...savedEnv };
  clock = 1_800_000_000_000;
});

afterAll(async () => {
  process.env = savedEnv;
  if (!canRun) return;
  await mock.stop();
  await rm(base, { recursive: true, force: true });
});

describe.skipIf(!canRun)('番組ごとの検出（偽のCMの道具、本物のffmpeg）', () => {
  it('CMの区間を最初の映像PTSからのミリ秒で返し、DRと変換済みの再生の原点を読む', async () => {
    clock = 1_800_000_000_000;
    const result = await runCmDetect(
      deps(),
      payload({
        converted: { mediaId: 77, path: join(archive, 'server1', 'converted.ts') },
      }),
      job,
    );
    expect(result.outcome).toBe('done');
    const body = last();
    expect(body).toMatchObject({
      kind: 'register-cm-segments',
      analysisId: 11,
      attempt: 2,
      recorder: RECORDER,
      recordId: ID,
      logoId: 9,
      outcome: 'done',
      // 区間の原点は、DRの再生の原点と同じ記録の頭の最初の映像PTS（join_logo_scpのフレーム番号の0。docs/design/cm-detection.md §4.5の5）
      originPts: firstVideoPts,
      playOriginPts: firstVideoPts,
      durationMs: Math.round((3597 * 1001) / 30),
      converted: { mediaId: 77, playOriginPts: startPts },
    });
    expect(body.skipReason).toBeUndefined();
    expect(body.matchRate).toBeCloseTo(2698 / 3597, 6);
    // フレーム1199〜2097がCM：1199 × 1001/30000秒から2098 × 1001/30000秒
    expect(body.segments).toEqual([
      {
        startMs: Math.round((1199 * 1001) / 30),
        endMs: Math.round((2098 * 1001) / 30),
        label: 'CM',
      },
    ]);
    // join_logo_scpの構成を残す（docs/design/cm-detection.md §4.30）
    expect(body.metrics).toMatchObject({ frameRate: [30000, 1001] });
    expect(body.metrics.structure).toContainEqual([1199, 2097, 0, 'CM']);
    // 作業領域は片づける
    await expect(stat(join(base, 'work', 'cm-detect-11'))).rejects.toThrow();
    expect(jobIds.registryCmDetect(11, 2)).toBe('registry-cm-detect-11-2');
  }, 120_000);

  it('一致率が50 %未満、またはCMが4割を超えたら、区間を残して使わない理由を返す', async () => {
    // ロゴは0〜900フレームのみ（一致率25 %）
    process.env.FAKE_CM_LOGO = '0-899';
    await runCmDetect(deps(), payload(), job);
    expect(last()).toMatchObject({ outcome: 'skipped', skipReason: 'logo_absent' });
    expect(last().segments).toHaveLength(1);

    // ロゴは出ているが、番組は頭の30秒だけ（CMが75 %）
    process.env.FAKE_CM_LOGO = '0-3596';
    process.env.FAKE_CM_TRIM = '0-898';
    await runCmDetect(deps(), payload(), job);
    expect(last()).toMatchObject({ outcome: 'skipped', skipReason: 'implausible' });
  }, 120_000);

  it('大きさがロゴと違えば、重い検出を当てずに返す', async () => {
    process.env.FAKE_CM_SIZE = '1440x1080';
    const log = join(base, 'fake.log');
    process.env.FAKE_LOG = log;
    await runCmDetect(deps(), payload(), job);
    expect(last()).toMatchObject({ outcome: 'skipped', skipReason: 'size_mismatch' });
    const calls = (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { tool: string }).tool);
    expect(calls).not.toContain('logoframe');
    await rm(log, { force: true });
  }, 120_000);

  it('上書きが近い・上書きされた録画は調べない。道具の失敗は例外（再試行）', async () => {
    await runCmDetect(deps(), payload({ overwriteAtMs: clock + 10 * 60_000 }), job);
    expect(last()).toMatchObject({
      outcome: 'skipped',
      skipReason: 'overwritten',
      matchRate: null,
    });
    await runCmDetect(deps(), payload({ recordId: GONE }), job);
    expect(last()).toMatchObject({ outcome: 'skipped', skipReason: 'overwritten' });
    registered.length = 0;
    process.env.FAKE_CM_FAIL = 'logoframe';
    await expect(runCmDetect(deps(), payload(), job)).rejects.toThrow();
    expect(registered).toEqual([]);
  }, 120_000);

  it('「残す」でコピーした放送画質は、記録が上書きされていてもコピーのファイルから調べる。置き場の外は読まない', async () => {
    clock = 1_800_000_000_000;
    const copy = join(archive, 'server1', 'converted.ts');
    const result = await runCmDetect(
      deps(),
      payload({ recordId: GONE, overwriteAtMs: null, archive: { path: copy } }),
      job,
    );
    expect(result.outcome).toBe('done');
    expect(last().segments.length).toBeGreaterThan(0);

    registered.length = 0;
    await runCmDetect(
      deps(),
      payload({ recordId: GONE, overwriteAtMs: null, archive: { path: join(base, 'src.ts') } }),
      job,
    );
    expect(last()).toMatchObject({
      outcome: 'skipped',
      skipReason: 'overwritten',
      error: CM_COPY_UNREADABLE_ERROR,
    });
  }, 120_000);

  it('予約で録ったDRは、全録の記録ではなく保存先のファイルを写して調べる。置き場の外・大きさの違うファイルは読まない（§4.27）', async () => {
    clock = 1_800_000_000_000;
    const file = join(archive, 'server1', 'converted.ts');
    // 全録の記録を指さない（mirakcは見ない）：recorder・recordIdがなくても読める
    const rest = payload();
    delete rest.recorder;
    delete rest.recordId;
    const reserved = (over: Partial<CmDetectPayload> = {}): CmDetectPayload => ({
      ...rest,
      overwriteAtMs: null,
      file: { path: file },
      ...over,
    });
    const result = await runCmDetect(deps(), reserved(), job);
    expect(result.outcome).toBe('done');
    const body = last();
    expect(body.recorder).toBeUndefined();
    expect(body.segments.length).toBeGreaterThan(0);
    expect(body.originPts).toBe(firstVideoPts);
    expect(body.metrics).toMatchObject({ source: 'fetched' });

    registered.length = 0;
    await runCmDetect(deps(), reserved({ file: { path: join(base, 'src.ts') } }), job);
    expect(last()).toMatchObject({ outcome: 'skipped', skipReason: 'overwritten' });
    registered.length = 0;
    await runCmDetect(deps(), reserved({ expectedSizeBytes: tsSize + 1 }), job);
    expect(last()).toMatchObject({ outcome: 'skipped', skipReason: 'overwritten' });
  }, 120_000);

  it('ロゴのデータが違えば始めない（再試行。coordinatorが置き直す）', async () => {
    await expect(
      runCmDetect(deps(), payload({ logo: { ...payload().logo, sha256: '0'.repeat(64) } }), job),
    ).rejects.toThrow(/ロゴのデータ/);
    expect(registered).toEqual([]);
  });
});

describe.skipIf(!canRun)('変換が残した録画データを使う（cm-detection.md §4.22）', () => {
  const redisText = new Map<string, string>();
  const sources = (): CmSourceStore => ({
    workDir: join(base, 'work'),
    worker: 'server',
    redis: {
      get: (key: string) => Promise.resolve(redisText.get(key) ?? null),
      set: (key: string, value: string) => {
        redisText.set(key, value);
        return Promise.resolve('OK');
      },
      del: (key: string) => Promise.resolve(redisText.delete(key) ? 1 : 0),
    } as unknown as CmSourceStore['redis'],
    log: pino({ level: 'silent' }),
    now: () => clock,
  });
  const withSources = (): CmDetectDeps => ({ ...deps(), sources: sources() });

  /** 変換の作業領域に録画を置いて、変換の終わりと同じに残す */
  async function keepFromConvert(startTimeMs = ID * 1000): Promise<void> {
    const dir = join(base, 'work', '77');
    await mkdir(dir, { recursive: true });
    await copyFile(join(base, 'src.ts'), join(dir, 'src.ts'));
    const kept = await keepCmSource(sources(), {
      src: join(dir, 'src.ts'),
      // 試験では録画の番号を記録の番号と同じにする
      recordingId: ID,
      recorder: RECORDER,
      recordId: ID,
      sizeBytes: tsSize,
      startTimeMs,
      minFreePercent: 0,
      workSpaceFactor: 0,
    });
    expect(kept).toEqual({ kept: true });
    await rm(dir, { recursive: true, force: true });
  }

  afterEach(async () => {
    redisText.clear();
    await rm(cmSourceRoot(join(base, 'work')), { recursive: true, force: true });
    await rm(join(base, 'work', 'cm-detect-11'), { recursive: true, force: true });
  });

  it('残した録画データがあれば取り出さずに調べ、終わったら片づける', async () => {
    clock = 1_800_000_000_000;
    await keepFromConvert();
    const before = mock.streamRequests;
    const result = await runCmDetect(withSources(), payload(), job);
    expect(result.outcome).toBe('done');
    expect(mock.streamRequests).toBe(before);
    expect(last().metrics).toMatchObject({ source: 'shared' });
    expect(last().originPts).toBe(firstVideoPts);
    // 引き取ったので、置き場にも検出の作業領域にも残らない。記録も消える
    expect(await hasCmSource(sources(), ID)).toBe(false);
    await expect(stat(join(base, 'work', 'cm-detect-11'))).rejects.toThrow();
    expect(redisText.size).toBe(0);
  }, 120_000);

  it('記録と合わなければ（録画の始まりが違う）、使わずに消して取り出し直す', async () => {
    await keepFromConvert(ID * 1000 + 1);
    const before = mock.streamRequests;
    const result = await runCmDetect(withSources(), payload(), job);
    expect(result.outcome).toBe('done');
    expect(mock.streamRequests).toBe(before + 1);
    expect(last().metrics).toMatchObject({ source: 'fetched' });
    expect(await hasCmSource(sources(), ID)).toBe(false);
  }, 120_000);

  it('道具の失敗（再試行）では録画データを作業領域に残し、次の試行は取り出さずに使う', async () => {
    await keepFromConvert();
    process.env.FAKE_CM_FAIL = 'logoframe';
    await expect(runCmDetect(withSources(), payload(), job)).rejects.toThrow();
    const workDir = join(base, 'work', 'cm-detect-11');
    expect((await stat(join(workDir, CM_SOURCE_FILE))).size).toBe(tsSize);
    delete process.env.FAKE_CM_FAIL;
    const before = mock.streamRequests;
    const result = await runCmDetect(withSources(), payload(), job);
    expect(result.outcome).toBe('done');
    expect(mock.streamRequests).toBe(before);
    expect(last().metrics).toMatchObject({ source: 'own' });
    await expect(stat(workDir)).rejects.toThrow();
  }, 120_000);

  it('workerの停止（更新の入れ替え）では、引き取った録画データを作業領域に残し、次の試行は取り出さずに使う', async () => {
    await keepFromConvert();
    const pidFile = join(base, 'logoframe.pid');
    await rm(pidFile, { force: true });
    process.env.FAKE_CM_HANG = 'logoframe';
    process.env.FAKE_CM_PID = pidFile;
    const stop = new AbortController();
    const before = mock.streamRequests;
    const running = runCmDetect({ ...withSources(), signal: stop.signal }, payload(), job);
    // 道具が始まったら止める
    const limit = Date.now() + 30_000;
    while ((await readFile(pidFile, 'utf8').catch(() => '')) === '') {
      if (Date.now() > limit) throw new Error('logoframeが始まらなかった');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    stop.abort();
    await expect(running).rejects.toThrow();
    expect(registered).toEqual([]);
    const workDir = join(base, 'work', 'cm-detect-11');
    expect((await stat(join(workDir, CM_SOURCE_FILE))).size).toBe(tsSize);
    // 共用の置き場からは引き取り済み（ほかの片づけ・マシンの対象にならない）
    expect(await hasCmSource(sources(), ID)).toBe(false);
    delete process.env.FAKE_CM_HANG;
    const result = await runCmDetect(withSources(), payload(), job);
    expect(result.outcome).toBe('done');
    expect(mock.streamRequests).toBe(before);
    expect(last().metrics).toMatchObject({ source: 'own' });
    await expect(stat(workDir)).rejects.toThrow();
  }, 120_000);

  it('取り出したときも印を書き、ほかのマシンが残した記録は要らないとして消す', async () => {
    redisText.set(`mirune:cm-source:${ID}`, JSON.stringify({ worker: 'enc2' }));
    process.env.FAKE_CM_FAIL = 'logoframe';
    await expect(runCmDetect(withSources(), payload(), job)).rejects.toThrow();
    expect(redisText.size).toBe(0);
    const workDir = join(base, 'work', 'cm-detect-11');
    const marker = JSON.parse(await readFile(join(workDir, 'source.json'), 'utf8')) as {
      recordId: number;
      sizeBytes: number;
    };
    expect(marker).toMatchObject({ recordId: ID, sizeBytes: tsSize });
    // 調べる前にDRの上書きが近づいたら、残した作業領域も片づける
    delete process.env.FAKE_CM_FAIL;
    await runCmDetect(withSources(), payload({ overwriteAtMs: clock + 60_000 }), job);
    expect(last()).toMatchObject({ outcome: 'skipped', skipReason: 'overwritten' });
    await expect(stat(workDir)).rejects.toThrow();
    expect(cmSourceKey(ID)).toBe(`rec-${ID}`);
  }, 120_000);
});
