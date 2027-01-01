import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CM_METHOD_VERSION } from '@mirune/shared/domain';
import { type CmLogoPayload, type RegistryPayload, redisKeys } from '@mirune/shared/queue';
import { findLowPriorityTools } from '../../adapters/cm/priority';
import { readFirstVideoPts } from '../../adapters/playback/ts-time';
import { resolveTool } from '../../adapters/toolchain';
import { MockMirakc } from '../../testing/mock-mirakc';
import type { CmJobDeps } from './common';
import { runLogoCheck } from './logo-check';

/*
 * ロゴの確かめ（logo-check）を、本物のffmpeg（取り出した録画のサムネイル）と偽のCMの道具（testing/fake-cm-bin。
 * 出力の形はworkerのイメージの中の本物が合成の録画に出したものと同じ）で通す。録画はffmpegで合成した2分のMPEG-2。
 * 偽の道具は、40〜70秒（フレーム1199〜2097）をCMとして返す。ffmpegがない環境では飛ばす。
 */

const ffmpeg = resolveTool('ffmpeg');
const encoders =
  ffmpeg === null ? '' : spawnSync(ffmpeg, ['-hide_banner', '-encoders']).stdout.toString();
const canRun = ffmpeg !== null && encoders.includes('mpeg2video');
const fakeBin = fileURLToPath(new URL('../../testing/fake-cm-bin', import.meta.url));

const RECORDER = 'ch_1';
const ID = 1_794_100_000;
const GONE = 1_794_100_500;
const SECONDS = 120;

let base: string;
let archive: string;
let tsSize: number;
let originPts: number;
let startPts: number;
const mock = new MockMirakc();
let baseUrl: string;
const registered: RegistryPayload[] = [];
const redisStore = new Map<string, Buffer>();
const LGD = Buffer.from('<logo data file ver0.1>fake');
const savedEnv = { ...process.env };

function deps(): CmJobDeps {
  return {
    ffmpeg: ffmpeg ?? 'ffmpeg',
    ffprobe: resolveTool('ffprobe') ?? 'ffprobe',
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
    } as CmJobDeps['registry'],
    redis: {
      getBuffer: (key: string) => Promise.resolve(redisStore.get(key) ?? null),
      set: () => Promise.resolve('OK' as const),
    },
    config: {
      workDir: join(base, 'work'),
      logDir: join(base, 'logs'),
      archiveRoot: archive,
      ringRoot: join(base, 'ring'),
    },
    log: pino({ level: 'silent' }),
    signal: new AbortController().signal,
  };
}

const target = (recordId: number, source: boolean) => ({
  recorder: RECORDER,
  recordId,
  programId: null,
  expectedSizeBytes: tsSize,
  durationMs: SECONDS * 1000,
  source,
});

/** 予約で録ったDR（ファイル）。全録の記録の番号はなく、録画の番号で指す（cm-detection.md §4.28） */
const RESERVED_RECORDING = 321;
const fileTarget = (path: string, source: boolean, expectedSizeBytes = tsSize) => ({
  recordingId: RESERVED_RECORDING,
  programId: null,
  expectedSizeBytes,
  durationMs: SECONDS * 1000,
  source,
  file: { path },
});

const payload = (
  targets: (ReturnType<typeof target> | ReturnType<typeof fileTarget>)[],
): Extract<CmLogoPayload, { kind: 'logo-check' }> => ({
  kind: 'logo-check',
  logoId: 9,
  channelId: 3,
  serviceId: 211,
  attempt: 4,
  mirakcABaseUrl: baseUrl,
  targetStorage: { id: 1, path: archive },
  lgdSha256: createHash('sha256').update(LGD).digest('hex'),
  frame: { width: 640, height: 360 },
  targets,
});

const job = { id: 'check', updateProgress: () => Promise.resolve() };

beforeAll(async () => {
  if (!canRun) return;
  base = realpathSync(await mkdtemp(join(tmpdir(), 'mirune-cm-check-')));
  archive = join(base, 'archive');
  await mkdir(archive, { recursive: true });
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
  originPts = readFirstVideoPts(data.subarray(0, 2 * 1024 * 1024)) ?? 0;
  // 区間の原点はffmpegの0秒（format.start_time。映像と音声の早い方）
  const probed = spawnSync(
    resolveTool('ffprobe') ?? 'ffprobe',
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
  // 偽の道具の区間の原点を、合成の録画の頭の映像PTSに合わせる（本物のtrim-planの--video-onlyと同じ）
  process.env.FAKE_CM_ORIGIN = String(originPts);
}, 120_000);

afterEach(() => {
  registered.length = 0;
  process.env = { ...savedEnv, FAKE_CM_ORIGIN: String(originPts) };
});

afterAll(async () => {
  process.env = savedEnv;
  if (!canRun) return;
  await mock.stop();
  await rm(base, { recursive: true, force: true });
});

describe.skipIf(!canRun)('ロゴの確かめ（偽のCMの道具、本物のffmpeg）', () => {
  it('録画ごとに一致率とCMの区間、サムネイルを登録し、最後の1本でfinalにする', async () => {
    expect(
      await runLogoCheck(deps(), payload([target(ID, true), target(GONE, false)]), job),
    ).toEqual({ checks: 2 });
    expect(registered.map((r) => r.kind)).toEqual(['register-cm-check', 'register-cm-check']);
    const [first, second] = registered;
    if (first?.kind !== 'register-cm-check' || second?.kind !== 'register-cm-check') return;
    expect(first.final).toBe(false);
    expect(first.check).toMatchObject({
      recordId: ID,
      source: true,
      // 区間の原点もDRの再生の原点も、頭の最初の映像PTS（cm-detection.md §4.5の5、§4.6）
      methodVersion: CM_METHOD_VERSION,
      originPts,
      playOriginPts: originPts,
      durationMs: Math.round((3597 * 1001) / 30),
    });
    expect(startPts).toBeLessThanOrEqual(originPts);
    // ロゴの区間 (1199 + 1499) ÷ 3597
    expect(first.check.matchRate).toBeCloseTo(2698 / 3597, 6);
    expect(first.check.segments).toHaveLength(1);
    const [segment] = first.check.segments;
    expect(segment?.startMs).toBe(Math.round((1199 * 3003) / 90));
    expect(segment?.endMs).toBe(Math.round((2098 * 3003) / 90));
    expect(segment?.label).toBe('CM');
    expect(segment?.thumbs).toEqual([`check-a4-${ID}-00-in.jpg`, `check-a4-${ID}-00-out.jpg`]);
    for (const thumb of segment?.thumbs ?? []) {
      expect((await stat(join(archive, 'cm-logos', '3', '9', thumb))).size).toBeGreaterThan(0);
    }
    // 上書きされた録画は、理由つきで返す
    expect(second.final).toBe(true);
    expect(second.check).toMatchObject({
      recordId: GONE,
      matchRate: 0,
      segments: [],
      error: 'record_gone',
    });
    // 作業領域は片づける
    await expect(stat(join(base, 'work', 'cm-logo-9-logo-check'))).rejects.toThrow();
  }, 120_000);

  it('代わりの録画・入れ替えた録画は、前に確かめた録画に続けて数える（§4.19）', async () => {
    const progress: unknown[] = [];
    const counting = {
      id: 'check-base',
      updateProgress: (value: unknown) => {
        progress.push(value);
        return Promise.resolve();
      },
    };
    expect(
      await runLogoCheck(deps(), { ...payload([target(GONE, false)]), progressBase: 3 }, counting),
    ).toEqual({ checks: 1 });
    expect(progress[0]).toMatchObject({ kind: 'logo-check', recording: 4, recordings: 4 });
    const [only] = registered;
    expect(only?.kind === 'register-cm-check' && only.final).toBe(true);
  }, 120_000);

  it('録画全体がCMと判定されたら（Trimなし）、録画全体を1つの区間にする', async () => {
    process.env.FAKE_CM_TRIM = '';
    process.env.FAKE_CM_LOGO = '';
    await runLogoCheck(deps(), payload([target(ID, true)]), job);
    const [only] = registered;
    if (only?.kind !== 'register-cm-check') throw new Error('登録がない');
    expect(only.final).toBe(true);
    expect(only.check.matchRate).toBe(0);
    expect(only.check.segments.map((s) => [s.startMs, s.endMs])).toEqual([
      [0, Math.round((3597 * 1001) / 30)],
    ]);
  }, 120_000);

  it('録画の大きさがロゴと違えば、その録画は理由つきで返す。道具の失敗も同じ', async () => {
    process.env.FAKE_CM_SIZE = '1440x1080';
    await runLogoCheck(deps(), payload([target(ID, true)]), job);
    expect(registered[0]).toMatchObject({ check: { error: 'size_mismatch', matchRate: 0 } });
    registered.length = 0;
    process.env.FAKE_CM_SIZE = '640x360';
    process.env.FAKE_CM_FAIL = 'logoframe';
    await runLogoCheck(deps(), payload([target(ID, true)]), job);
    expect(registered[0]?.kind === 'register-cm-check' && registered[0].check.error).toMatch(
      /logoframe|nice|ionice/,
    );
  }, 120_000);

  it('予約で録ったDR（ファイル）は、保存先から作業領域に写して確かめ、録画の番号で返す（§4.28）', async () => {
    const reserved = join(archive, 'reserved', 'drama.ts');
    await mkdir(join(archive, 'reserved'), { recursive: true });
    await copyFile(join(base, 'src.ts'), reserved);
    await runLogoCheck(deps(), payload([fileTarget(reserved, true)]), job);
    const [only] = registered;
    if (only?.kind !== 'register-cm-check') throw new Error('登録がない');
    expect(only.final).toBe(true);
    // 録画の番号だけで指し（記録の番号はない）、全録の記録と同じ結果が出る
    expect(only.check).toMatchObject({
      recordingId: RESERVED_RECORDING,
      source: true,
      originPts,
      playOriginPts: originPts,
    });
    expect(only.check.recorder).toBeUndefined();
    expect(only.check.recordId).toBeUndefined();
    expect(only.check.matchRate).toBeCloseTo(2698 / 3597, 6);
    expect(only.check.segments[0]?.thumbs).toEqual([
      `check-a4-${RESERVED_RECORDING}-00-in.jpg`,
      `check-a4-${RESERVED_RECORDING}-00-out.jpg`,
    ]);
    // 保存先のDRには何も書かない（索引は作業領域に出る）。作業領域は片づける
    await expect(stat(`${reserved}.dtvindex`)).rejects.toThrow();
    await expect(stat(join(base, 'work', 'cm-logo-9-logo-check'))).rejects.toThrow();
  }, 120_000);

  it('予約で録ったDRのファイルが見つからない・大きさが違う・保存先の外なら、理由つきで返す', async () => {
    const reserved = join(archive, 'reserved', 'drama.ts');
    await runLogoCheck(
      deps(),
      payload([
        fileTarget(join(archive, 'reserved', 'none.ts'), false),
        fileTarget(reserved, false, tsSize + 1),
        fileTarget(join(base, 'src.ts'), false),
      ]),
      job,
    );
    const errors = registered.map((r) => (r.kind === 'register-cm-check' ? r.check.error : null));
    expect(errors).toEqual(['record_gone', 'record_gone', 'record_gone']);
    expect(
      registered.every((r) => r.kind === 'register-cm-check' && r.check.recordingId === 321),
    ).toBe(true);
  }, 120_000);

  it('ロゴのデータが違えば始めない', async () => {
    const wrong = { ...payload([target(ID, true)]), lgdSha256: '0'.repeat(64) };
    await expect(runLogoCheck(deps(), wrong, job)).rejects.toMatchObject({ reason: 'tool_failed' });
    expect(registered).toEqual([]);
  });
});
