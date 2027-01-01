import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CmDetectPayload, CmLogoPayload, RegistryPayload } from '@mirune/shared/queue';
import { findLowPriorityTools } from '../../adapters/cm/priority';
import { resolveCmToolchain, resolveTool } from '../../adapters/toolchain';
import { MockMirakc } from '../../testing/mock-mirakc';
import { runCmDetect } from './cm-detect';
import type { CmJobDeps } from './common';
import { runLogoCheck } from './logo-check';
import { runLogoScan } from './logo-scan';

/*
 * CMスキップの通し（docs/design/cm-detection.md §6の結合テスト）：本物のCMの道具（dtvindex・chapter_exe・logoframe・
 * join_logo_scp）とffmpegで、logo-scan → logo-check → cm-detect を通す。workerのイメージの中で動かす
 * （MIRUNE_CM_E2E=1のときだけ。道具のない環境では飛ばす）。手元では、workerのイメージ（cpu）の道具とnode・ffmpegを
 * 入れたubuntu:24.04のコンテナにリポジトリを写し、`pnpm install`のあと`MIRUNE_CM_E2E=1 pnpm exec vitest run <このファイル>`。
 *
 * 録画はffmpegで合成する（MPEG-2、1440×1080、29.97fps）：番組の部分は、明るさと色が時間で変わる背景にtestsrc2の
 * 動く絵を重ね、右上に白の35 %の「L」の形（透かしロゴのつもり）を重ねる。その間に、ロゴのない15秒・30秒・15秒の
 * 「CM」（別の絵と別の音）を挟み、境界の前後0.4秒は無音にする。
 *   番組 0〜60秒、CM 60〜75秒・75〜105秒、番組 105〜165秒、CM 165〜180秒、番組 180〜270秒
 * 確かめること：CMの区間が合成の境界から±0.5秒、作ったロゴの一致率が本編の割合（210 ÷ 270）±5ポイント。
 */

const ffmpeg = resolveTool('ffmpeg');
const ffprobe = resolveTool('ffprobe');
const tools = resolveCmToolchain(process.env).toolchain;
const canRun =
  process.env.MIRUNE_CM_E2E === '1' && ffmpeg !== null && ffprobe !== null && tools !== null;

/** 道具のログと結果を出すとき（MIRUNE_CM_E2E_LOG=info）。空なら出さない */
const LOG_LEVEL = process.env.MIRUNE_CM_E2E_LOG ?? '';

const RECORDER = 'ch_1';
const ID = 1_794_300_000;
const FPS = '30000/1001';
const W = 1440;
const H = 1080;
/** ロゴ（白の35 %の「L」）と、解析に使う矩形（ロゴの周りに8画素の余白） */
const LOGO = [
  { x: 1240, y: 40, w: 120, h: 24 },
  { x: 1240, y: 64, w: 24, h: 40 },
];
const RECT = { x: 1232, y: 32, w: 136, h: 80 };

interface Part {
  kind: 'program' | 'cm';
  sec: number;
  source?: string;
  tone: number;
}
const PARTS: Part[] = [
  { kind: 'program', sec: 60, tone: 440 },
  { kind: 'cm', sec: 15, source: `testsrc=s=${W}x${H}`, tone: 880 },
  { kind: 'cm', sec: 30, source: `smptehdbars=s=${W}x${H}`, tone: 660 },
  { kind: 'program', sec: 60, tone: 440 },
  { kind: 'cm', sec: 15, source: `rgbtestsrc=s=${W}x${H}`, tone: 990 },
  { kind: 'program', sec: 90, tone: 440 },
];
const TOTAL_SEC = PARTS.reduce((sum, part) => sum + part.sec, 0);
const PROGRAM_SEC = PARTS.filter((p) => p.kind === 'program').reduce((s, p) => s + p.sec, 0);
/** 合成のCMの区間（秒）。続いたCMは1つの区間になる */
const EXPECTED_CM = [
  { start: 60, end: 105 },
  { start: 165, end: 180 },
];

let base: string;
let archive: string;
let tsSize: number;
const mock = new MockMirakc();
let baseUrl: string;
const registered: RegistryPayload[] = [];
const redisStore = new Map<string, Buffer>();

function makeTs(dest: string): void {
  const filters: string[] = [];
  const labels: string[] = [];
  PARTS.forEach((part, i) => {
    const d = part.sec;
    if (part.kind === 'program') {
      filters.push(
        `color=c=0x806850:s=${W}x${H}:r=${FPS}:d=${d},format=yuv420p,hue=H=t*0.9+${i}:s=1.6,` +
          `eq=brightness='0.28*sin(t*0.55+${i})':eval=frame[bg${i}]`,
        `testsrc2=s=960x540:r=${FPS}:d=${d}[ts${i}]`,
        `[bg${i}][ts${i}]overlay=240:270,` +
          LOGO.map(
            (b) => `drawbox=x=${b.x}:y=${b.y}:w=${b.w}:h=${b.h}:color=white@0.35:t=fill`,
          ).join(',') +
          `,format=yuv420p[v${i}]`,
      );
    } else {
      filters.push(`${part.source ?? 'testsrc'}:r=${FPS}:d=${d},format=yuv420p[v${i}]`);
    }
    filters.push(
      `sine=f=${part.tone}:sample_rate=48000:d=${d},` +
        `volume='if(between(t\\,0.4\\,${d - 0.4})\\,0.5\\,0)':eval=frame,` +
        `aformat=channel_layouts=stereo[a${i}]`,
    );
    labels.push(`[v${i}][a${i}]`);
  });
  filters.push(`${labels.join('')}concat=n=${PARTS.length}:v=1:a=1[v][a]`);
  const made = spawnSync(
    ffmpeg ?? 'ffmpeg',
    [
      ...['-v', 'error', '-y', '-filter_complex', filters.join(';'), '-map', '[v]', '-map', '[a]'],
      ...['-c:v', 'mpeg2video', '-b:v', '6M', '-g', '15', '-bf', '2'],
      ...['-c:a', 'mp2', '-b:a', '192k', '-f', 'mpegts', dest],
    ],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (made.status !== 0) throw new Error(`合成の録画を作れなかった: ${made.stderr}`);
}

function deps(): CmJobDeps {
  if (tools === null) throw new Error('CMの道具がない');
  return {
    ffmpeg: ffmpeg ?? 'ffmpeg',
    ffprobe: ffprobe ?? 'ffprobe',
    cm: tools,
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
    log: pino({ level: LOG_LEVEL === '' ? 'silent' : LOG_LEVEL }),
    signal: new AbortController().signal,
  };
}

const job = (id: string) => ({ id, updateProgress: () => Promise.resolve() });

const common = () => ({
  logoId: 7,
  channelId: 3,
  serviceId: 1040,
  attempt: 1,
  mirakcABaseUrl: baseUrl,
  targetStorage: { id: 1, path: archive },
});

const source = () => ({
  recorder: RECORDER,
  recordId: ID,
  programId: null,
  expectedSizeBytes: tsSize,
  durationMs: TOTAL_SEC * 1000,
});

/** 見つかった区間が、合成のCMの区間に±0.5秒で合うか */
function expectSegments(segments: readonly { startMs: number; endMs: number }[]): void {
  if (LOG_LEVEL !== '') console.log(JSON.stringify(segments));
  const found = segments.map((s) => ({ start: s.startMs / 1000, end: s.endMs / 1000 }));
  expect(found).toHaveLength(EXPECTED_CM.length);
  EXPECTED_CM.forEach((expected, i) => {
    expect(Math.abs((found[i]?.start ?? -99) - expected.start)).toBeLessThanOrEqual(0.5);
    expect(Math.abs((found[i]?.end ?? -99) - expected.end)).toBeLessThanOrEqual(0.5);
  });
}

beforeAll(async () => {
  if (!canRun) return;
  base = realpathSync(await mkdtemp(join(tmpdir(), 'mirune-cm-e2e-')));
  archive = join(base, 'archive');
  await mkdir(join(base, 'logs', 'jobs'), { recursive: true });
  await mkdir(join(base, 'work'), { recursive: true });
  await mkdir(join(base, 'ring'), { recursive: true });
  await mkdir(archive, { recursive: true });
  const ts = join(base, 'src.ts');
  makeTs(ts);
  const data = await readFile(ts);
  tsSize = data.length;
  mock.addRecorder({
    name: RECORDER,
    serviceId: 1040,
    networkId: 32738,
    mirakcServiceId: 3273801040,
    records: [
      {
        id: ID,
        startTime: ID * 1000,
        duration: TOTAL_SEC * 1000,
        size: tsSize,
        recording: false,
        program: {
          id: 1,
          eventId: 1,
          serviceId: 1040,
          networkId: 32738,
          startAt: ID * 1000,
          duration: TOTAL_SEC * 1000,
          name: '合成',
        },
      },
    ],
  });
  mock.streams.set(`${RECORDER}/${ID}`, data);
  baseUrl = await mock.start();
}, 600_000);

afterAll(async () => {
  if (!canRun) return;
  await mock.stop();
  if (process.env.MIRUNE_CM_E2E_KEEP !== '1') await rm(base, { recursive: true, force: true });
});

describe.skipIf(!canRun)('CMスキップの通し（本物の道具、合成の録画）', () => {
  it('logo-scan → logo-check → cm-detectで、CMの区間と一致率が合成と合う', async () => {
    const scan: Extract<CmLogoPayload, { kind: 'logo-scan' }> = {
      kind: 'logo-scan',
      ...common(),
      source: source(),
      frame: { width: W, height: H },
      rect: RECT,
    };
    expect(await runLogoScan(deps(), scan, job('scan'))).toEqual({ ok: true });
    const scanned = registered.find((r) => r.kind === 'register-cm-scan');
    if (scanned?.kind !== 'register-cm-scan') throw new Error('解析の登録がない');
    // Iフレームだけで、AviUtlと同じ手順で読み取れる（背景が平らな場面が多い）
    expect(scanned.stats).toMatchObject({ frames: 'key', seed: 'all' });
    expect(scanned.stats.validPixels).toBeGreaterThanOrEqual(0.8 * (120 * 24 + 24 * 40));
    expect(scanned.stats.meanOpacity).toBeGreaterThan(0.3);
    expect(scanned.stats.meanOpacity).toBeLessThan(0.4);

    const check: Extract<CmLogoPayload, { kind: 'logo-check' }> = {
      kind: 'logo-check',
      ...common(),
      lgdSha256: scanned.lgdSha256,
      frame: { width: W, height: H },
      targets: [{ ...source(), source: true }],
    };
    expect(await runLogoCheck(deps(), check, job('check'))).toEqual({ checks: 1 });
    const checked = registered.find((r) => r.kind === 'register-cm-check');
    if (checked?.kind !== 'register-cm-check') throw new Error('確かめの登録がない');
    expect(checked.check.error).toBeUndefined();
    expect(Math.abs(checked.check.matchRate - PROGRAM_SEC / TOTAL_SEC)).toBeLessThanOrEqual(0.05);
    expectSegments(checked.check.segments);

    const detect: CmDetectPayload = {
      analysisId: 1,
      attempt: 0,
      recorder: RECORDER,
      recordId: ID,
      programId: 1,
      channelId: 3,
      serviceId: 1040,
      mirakcABaseUrl: baseUrl,
      expectedSizeBytes: tsSize,
      expectedDurationMs: TOTAL_SEC * 1000,
      overwriteAtMs: Date.now() + 24 * 3_600_000,
      logo: { id: 7, sha256: scanned.lgdSha256, frameWidth: W, frameHeight: H },
    };
    const result = await runCmDetect(deps(), detect, job('detect'));
    expect(result.outcome).toBe('done');
    expect(Math.abs((result.matchRate ?? 0) - PROGRAM_SEC / TOTAL_SEC)).toBeLessThanOrEqual(0.05);
    expectSegments(result.segments);
    expect(result.originPts).not.toBeNull();
    expect(result.playOriginPts).not.toBeNull();
    // 区間の原点（format.start_time）はDRの再生の原点（最初の映像PTS）と同じか手前
    expect((result.playOriginPts ?? 0) - (result.originPts ?? 0)).toBeGreaterThanOrEqual(0);
    // 結果を見るとき（MIRUNE_CM_E2E_LOG=info）
    if (LOG_LEVEL !== '') {
      console.log(JSON.stringify({ scan: scanned.stats, check: checked.check, detect: result }));
    }
  }, 1_800_000);
});
