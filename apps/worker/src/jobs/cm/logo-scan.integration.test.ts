import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CmLogoPayload, RegistryPayload } from '@mirune/shared/queue';
import { redisKeys } from '@mirune/shared/queue';
import { createMirakcClient } from '@mirune/shared/mirakc';
import { findLowPriorityTools } from '../../adapters/cm/priority';
import { jpegSize } from '../../adapters/ffmpeg/frames';
import { resolveTool } from '../../adapters/toolchain';
import { MockMirakc } from '../../testing/mock-mirakc';
import type { CmJobDeps } from './common';
import { readLgd } from '@mirune/shared/domain';
import { lgdToLuma } from './logo-estimate';
import { FRAME_READ_BYTES, framePosition, runLogoFrames } from './logo-frames';
import { runLogoScan } from './logo-scan';

/*
 * 本物のffmpegで、場面の1枚（logo-frames）とロゴ解析（logo-scan）を通す。録画はffmpegで合成する：
 * 単色の背景の明るさと色を時間で変え（周りが単色の場面ばかりになる）、右上に白の50 %の四角（透かしロゴのつもり）を
 * 重ね、20秒のうち6秒は四角を消す（CMのつもり）。MPEG-2、Iフレームは0.5秒ごと。放送の録画は使わない。
 * ffmpegがない環境では飛ばす。
 */

const ffmpeg = resolveTool('ffmpeg');
const encoders =
  ffmpeg === null ? '' : spawnSync(ffmpeg, ['-hide_banner', '-encoders']).stdout.toString();
const canRun = ffmpeg !== null && encoders.includes('mpeg2video');

const RECORDER = 'ch_1';
const ID = 1_794_000_000;
const SECONDS = 60;
/** 四角（ロゴ）の位置。解析の矩形は周りに4画素の余白を取る */
const BOX = { x: 540, y: 20, w: 64, h: 24 };
const RECT = { x: 536, y: 16, w: 72, h: 32 };

let base: string;
let archive: string;
let tsSize: number;
const mock = new MockMirakc();
let baseUrl: string;

function makeTs(dest: string): void {
  const video = [
    `color=c=black:s=640x360:r=30000/1001:d=${SECONDS}`,
    'format=yuv420p',
    "geq=lum='128+90*sin(T*1.7)':cb='128+50*sin(T*0.9)':cr='128+50*cos(T*1.3)'",
    `drawbox=x=${BOX.x}:y=${BOX.y}:w=${BOX.w}:h=${BOX.h}:color=white@0.5:t=fill:enable='lt(mod(t\\,20)\\,14)'`,
  ].join(',');
  const made = spawnSync(
    ffmpeg ?? 'ffmpeg',
    [
      ...['-v', 'error', '-y', '-f', 'lavfi', '-i', video],
      ...['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${SECONDS}`],
      // 背景の色が毎フレーム変わるので、場面の切り替わりでIフレームを足さない（放送と同じ0.5秒ごとにする）
      ...['-c:v', 'mpeg2video', '-g', '15', '-bf', '0', '-q:v', '2', '-sc_threshold', '1000000000'],
      ...['-c:a', 'mp2', '-b:a', '128k', '-f', 'mpegts', dest],
    ],
    { encoding: 'utf8' },
  );
  if (made.status !== 0) throw new Error(`合成の録画を作れなかった: ${made.stderr}`);
}

const registered: RegistryPayload[] = [];
const redisStore = new Map<string, Buffer>();

function deps(): CmJobDeps {
  return {
    ffmpeg: ffmpeg ?? 'ffmpeg',
    ffprobe: resolveTool('ffprobe') ?? 'ffprobe',
    cm: {
      dtvindex: '/nonexistent/dtvindex',
      chapterExe: '/nonexistent/chapter_exe',
      logoframe: '/nonexistent/logoframe',
      joinLogoScp: '/nonexistent/join_logo_scp',
      jlDir: '/nonexistent/JL',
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
      set: (key: string, value: Buffer | string) => {
        redisStore.set(key, Buffer.isBuffer(value) ? value : Buffer.from(value));
        return Promise.resolve('OK' as const);
      },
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

const progress: Record<string, unknown>[] = [];
const job = (id: string) => ({
  id,
  updateProgress: (value: Record<string, unknown>) => {
    progress.push(value);
    return Promise.resolve();
  },
});

const common = () => ({
  logoId: 7,
  channelId: 3,
  serviceId: 211,
  attempt: 2,
  mirakcABaseUrl: baseUrl,
  targetStorage: { id: 1, path: archive },
});

const source = () => ({
  recorder: RECORDER,
  recordId: ID,
  programId: null,
  expectedSizeBytes: tsSize,
  durationMs: SECONDS * 1000,
});

beforeAll(async () => {
  if (!canRun) return;
  base = realpathSync(await mkdtemp(join(tmpdir(), 'mirune-cm-scan-')));
  archive = join(base, 'archive');
  await mkdir(join(archive, 'storage'), { recursive: true });
  const ts = join(base, 'src.ts');
  makeTs(ts);
  const data = await readFile(ts);
  tsSize = data.length;
  mock.addRecorder({
    name: RECORDER,
    serviceId: 211,
    networkId: 4,
    mirakcServiceId: 400211,
    records: [
      {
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
      },
    ],
  });
  mock.streams.set(`${RECORDER}/${ID}`, data);
  baseUrl = await mock.start();
}, 120_000);

afterAll(async () => {
  if (!canRun) return;
  await mock.stop();
  await rm(base, { recursive: true, force: true });
});

describe.skipIf(!canRun)('ロゴ作り（本物のffmpeg）', () => {
  it('場面：録画の40 %の位置から1枚を符号化の大きさのJPEGで書き、大きさと一緒に登録を積む。読むのは一部だけ', async () => {
    registered.length = 0;
    const requests: string[] = [];
    const payload: Extract<CmLogoPayload, { kind: 'logo-frames' }> = {
      kind: 'logo-frames',
      ...common(),
      round: 0,
      source: source(),
    };
    const watched = deps();
    watched.createClient = (url) => {
      const client = createMirakcClient({ baseUrl: url });
      return {
        ...client,
        recordStreamUrl: (recorder: string, id: number) => {
          const streamUrl = client.recordStreamUrl(recorder, id);
          requests.push(String(streamUrl));
          return streamUrl;
        },
      };
    };
    expect(await runLogoFrames(watched, payload, job('frames'))).toEqual({ frames: 1 });
    const [result] = registered;
    expect(result?.kind).toBe('register-cm-frames');
    if (result?.kind !== 'register-cm-frames') return;
    expect(result).toMatchObject({
      logoId: 7,
      attempt: 2,
      round: 0,
      frame: { width: 640, height: 360 },
    });
    expect(result.frames).toHaveLength(1);
    const [frame] = result.frames;
    if (frame === undefined) return;
    expect(frame.index).toBe(0);
    expect(frame.sec).toBeCloseTo(SECONDS * framePosition(0), 0);
    const dir = join(archive, 'cm-logos', '3', '7');
    expect(jpegSize(await readFile(join(dir, frame.file)))).toEqual({ width: 640, height: 360 });
    // 記録を読みにいったのは1回（1か所）だけ
    expect(requests).toHaveLength(1);
    expect(FRAME_READ_BYTES).toBeLessThan(tsSize);

    // 「別の場面にする」：別の位置の1枚を、別の名前で
    registered.length = 0;
    expect(await runLogoFrames(deps(), { ...payload, round: 1 }, job('frames-1'))).toEqual({
      frames: 1,
    });
    const [next] = registered;
    if (next?.kind !== 'register-cm-frames') throw new Error('登録がない');
    expect(next.round).toBe(1);
    expect(next.frames[0]?.file).not.toBe(frame.file);
    expect(next.frames[0]?.sec).toBeCloseTo(SECONDS * framePosition(1), 0);
  }, 60_000);

  it('解析：矩形の周りが単色の場面から、四角の不透明度と色を取り戻し、ロゴのデータと絵を作る', async () => {
    registered.length = 0;
    progress.length = 0;
    const payload: Extract<CmLogoPayload, { kind: 'logo-scan' }> = {
      kind: 'logo-scan',
      ...common(),
      source: source(),
      frame: { width: 640, height: 360 },
      rect: RECT,
    };
    expect(await runLogoScan(deps(), payload, job('scan'))).toEqual({ ok: true });
    const [result] = registered;
    expect(result?.kind).toBe('register-cm-scan');
    if (result?.kind !== 'register-cm-scan') return;
    // Iフレームは0.5秒ごと：60秒で約120場面。四角のある場面は14 ÷ 20
    expect(result.stats.scenes).toBeGreaterThanOrEqual(115);
    expect(result.stats.scenes).toBeLessThanOrEqual(125);
    expect(result.stats.uniformScenes).toBe(result.stats.scenes);
    expect(Math.abs(result.stats.overlapScenes - result.stats.scenes * 0.7)).toBeLessThanOrEqual(6);
    expect(Math.abs(result.stats.validPixels - BOX.w * BOX.h)).toBeLessThanOrEqual(
      BOX.w * 2 + BOX.h * 2,
    );
    expect(result.stats.meanOpacity).toBeGreaterThan(0.42);
    expect(result.stats.meanOpacity).toBeLessThan(0.58);
    expect(await stat(join(archive, 'cm-logos', '3', '7', result.preview))).toBeTruthy();
    expect(progress.some((p) => typeof p.scenes === 'number')).toBe(true);

    const lgd = redisStore.get(redisKeys.cmLogoLgd(7));
    expect(lgd).toBeDefined();
    const logo = readLgd(new Uint8Array(lgd ?? Buffer.alloc(0)));
    expect(logo).toMatchObject({ name: 'mirune-211-7', ...RECT });
    // 四角の真ん中あたりの画素は不透明度約0.5、白（8 bitで235前後）
    const center = ((BOX.y - RECT.y + 12) * RECT.w + (BOX.x - RECT.x + 32)) * 6;
    expect((logo.pixels[center] ?? 0) / 1000).toBeGreaterThan(0.45);
    expect((logo.pixels[center] ?? 0) / 1000).toBeLessThan(0.55);
    expect(Math.abs(lgdToLuma(logo.pixels[center + 1] ?? 0) - 235)).toBeLessThan(10);
    // 矩形の左上の余白（四角の外）はロゴなし（圧縮の崩れで、有効な画素の下限より小さい値は残る）
    expect(logo.pixels[0] ?? 0).toBeLessThan(50);
    // 作業領域は片づける
    await expect(stat(join(base, 'work', 'cm-logo-7-logo-scan'))).rejects.toThrow();
  }, 120_000);

  it('ロゴの出ていない場所を選ぶと「ロゴを読み取れません」で終える', async () => {
    registered.length = 0;
    const payload: Extract<CmLogoPayload, { kind: 'logo-scan' }> = {
      kind: 'logo-scan',
      ...common(),
      source: source(),
      frame: { width: 640, height: 360 },
      rect: { x: 100, y: 200, w: 72, h: 32 },
    };
    await expect(runLogoScan(deps(), payload, job('scan-empty'))).rejects.toMatchObject({
      reason: 'logo_unreadable',
    });
    expect(registered).toEqual([]);
  }, 120_000);
});
