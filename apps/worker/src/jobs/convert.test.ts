import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UnrecoverableError } from 'bullmq';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GPU_LOST_RETRY_MS,
  isGpuInputReadFailure,
  isInputReadFailure,
  isUndecodedFailure,
} from '@mirune/shared/domain';
import { type ConvertPayload, redisKeys } from '@mirune/shared/queue';
import { createNvencEncoder } from '../adapters/encoders/nvencc';
import { createSoftwareEncoder } from '../adapters/encoders/software';
import { createStorageMarkerGuard } from '../adapters/storage-marker';
import type { Toolchain } from '../adapters/toolchain';
import { MockMirakc } from '../testing/mock-mirakc';
import { buildTs } from '../testing/ts-fixture';
import type { TsInspection } from '../adapters/tsinspect';
import { type CmSourceStore, cmSourceKey, cmSourceRoot, listCmSources } from './cm/shared-source';
import { TimeshiftLocationError } from '@mirune/shared/mirakc';
import { timeshiftClient } from '../adapters/timeshift-client';
import { sectionsMetaPath } from '@mirune/shared/playback';
import { hasDirectMargin } from './convert-direct';
import {
  RetryLater,
  errorsInProgram,
  runConvert,
  type ConvertConfig,
  type ConvertDeps,
} from './convert';

const fakeBin = (name: string) =>
  fileURLToPath(new URL(`../testing/fake-bin/${name}`, import.meta.url));
const nvencc = fakeBin('nvencc');
const toolchain: Toolchain = {
  tsreplace: fakeBin('tsreplace'),
  ffmpeg: fakeBin('ffmpeg'),
  ffprobe: fakeBin('ffprobe'),
};

const RECORDER = 'ch_3273801040';
const RECORD_ID = 1793983367;
const RECORDING_ID = 4242;

const probeJson = (
  over: { codec?: string; fps?: string; duration?: number; start?: number } = {},
) =>
  JSON.stringify({
    streams: [
      {
        index: 0,
        id: '0x111',
        codec_type: 'video',
        codec_name: over.codec ?? 'hevc',
        width: 1440,
        height: 1080,
        avg_frame_rate: over.fps ?? '60000/1001',
      },
      { index: 1, id: '0x112', codec_type: 'audio', codec_name: 'aac' },
    ],
    format: {
      duration: String(over.duration ?? 2773.35),
      ...(over.start === undefined ? {} : { start_time: String(over.start) }),
    },
  });

const mock = new MockMirakc();
let mirakcUrl: string;
let root: string;
let config: ConvertConfig;
let logFile: string;
const saved: Record<string, string | undefined> = {};

function fake(env: Record<string, string>) {
  for (const [key, value] of Object.entries(env)) {
    saved[key] ??= process.env[key];
    process.env[key] = value;
  }
}

const calls = () =>
  existsSync(logFile)
    ? readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { tool: string; argv: string[] })
    : [];

const registry = {
  add: vi.fn(() => Promise.resolve({})),
  getJob: vi.fn(() => Promise.resolve(undefined)),
};

function deps(over: Partial<ConvertDeps> = {}): ConvertDeps {
  return {
    toolchain,
    encoder: createNvencEncoder(nvencc),
    registry: registry as unknown as ConvertDeps['registry'],
    config,
    log: pino({ level: 'silent' }),
    ...over,
  };
}

function payload(over: Partial<ConvertPayload> = {}): ConvertPayload {
  return {
    mediaId: 7,
    programId: 327380104010752,
    recordingId: RECORDING_ID,
    recorder: RECORDER,
    recordId: RECORD_ID,
    mirakcABaseUrl: mirakcUrl,
    expectedSizeBytes: source.length,
    expectedDurationMs: 2_773_000,
    profileSnapshot: {
      id: 5,
      name: 'その他',
      fpsMode: 'cfr60',
      deinterlace: 'bwdif',
      qualityParams: { high: { qvbr: 32 }, standard: { qvbr: 36 }, long: { qvbr: 40 } },
      extraArgs: [],
    },
    quality: 'standard',
    targetStorage: { id: 2, path: join(config.archiveRoot, 'main') },
    targetRelPath: '日テレ１/2026/11/327380104010752-1793983367.ts',
    channelLabel: '日テレ１',
    attempt: 0,
    ...over,
  };
}

const stagesOf = (j: { updateProgress: { mock: { calls: unknown[][] } } }) =>
  j.updateProgress.mock.calls.map((c) => (c[0] as { stage: string }).stage);

/** 記録した進み具合（updateProgressに渡した値）を、変換（encoding）の割合のあるものに絞って取り出す */
const recordedPercents = (j: { updateProgress: { mock: { calls: unknown[][] } } }) =>
  (j.updateProgress.mock.calls as [{ stage: string; percent?: number; etaSec?: number }][])
    .map((c) => c[0])
    .filter((p) => p.stage === 'encoding' && p.percent !== undefined);

const job = (attemptsMade = 0) => ({
  id: 'convert-7',
  attemptsMade,
  updateProgress: vi.fn(() => Promise.resolve()),
});

let source = buildTs({ videoPackets: 800, audioPackets: 200, dataPackets: 100, teiAt: [20, 21] });

function setRecord(over: { recording?: boolean; size?: number } = {}) {
  mock.recorders.clear();
  mock.addRecorder({
    name: RECORDER,
    serviceId: 1040,
    networkId: 32738,
    mirakcServiceId: 3273801040,
    records: [
      {
        id: RECORD_ID,
        startTime: Date.UTC(2026, 10, 6, 16, 42, 47),
        duration: 2_773_000,
        size: over.size ?? source.length,
        recording: over.recording ?? false,
        program: {
          id: 327380104010752,
          eventId: 10752,
          serviceId: 1040,
          networkId: 32738,
          startAt: Date.UTC(2026, 10, 6, 16, 29),
          duration: 3_600_000,
          name: 'バズリズム０２',
        },
      },
    ],
  });
  mock.streams.set(`${RECORDER}/${RECORD_ID}`, source);
}

beforeAll(async () => {
  mirakcUrl = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mirune-convert-'));
  config = {
    workDir: join(root, 'work'),
    logDir: join(root, 'logs'),
    archiveRoot: join(root, 'archive'),
    ringRoot: join(root, 'ring'),
    mode: 'auto',
    decoder: 'auto',
    fullDecodeCheck: false,
  };
  await mkdir(join(root, 'archive', 'main'), { recursive: true });
  logFile = join(root, 'fake.log');
  source = buildTs({ videoPackets: 800, audioPackets: 200, dataPackets: 100, teiAt: [20, 21] });
  mock.reset();
  setRecord();
  registry.add.mockClear();
  fake({
    FAKE_LOG: logFile,
    FAKE_TSREPLACE: 'ok',
    FAKE_TSREPLACE_KEEP_TEI: '0',
    FAKE_FFPROBE_SRC: probeJson({ codec: 'mpeg2video', fps: '30000/1001', duration: 2773.4 }),
    FAKE_FFPROBE_OUT: probeJson(),
    // 直接読み：頭の開始1.4秒、末尾の終了2774.75秒（元の長さ2773.35秒）
    FAKE_FFPROBE_HEAD: probeJson({ codec: 'mpeg2video', fps: '30000/1001', start: 1.4 }),
    FAKE_FFPROBE_TAIL: probeJson({ duration: 0.75, start: 2774 }),
    FAKE_FFMPEG_THUMB_FAIL: '0',
    FAKE_FFMPEG_ERRORS: '0',
    FAKE_STDERR_NOISE: '0',
    FAKE_ENCODER_READ_FAIL: '',
    FAKE_ENCODER_GPU_LOST: '',
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
});

describe('runConvert', () => {
  it('1回目は一括（-e）で変換し、検証・サムネイル・配置・登録依頼まで通る', async () => {
    const j = job();
    const result = await runConvert(deps(), payload(), j);

    const final = join(
      config.archiveRoot,
      'main',
      '日テレ１/2026/11/327380104010752-1793983367.ts',
    );
    expect(result).toMatchObject({
      storageId: 2,
      path: final,
      thumbnailPath: final.replace(/\.ts$/, '.jpg'),
      sourceTei: 2,
      sourceScrambled: 0,
      sha256: null,
      durationMs: 2_773_350,
    });
    // 置き場に変換版とサムネイルがあり、作業領域は消えている
    expect((await stat(final)).size).toBe(result.sizeBytes);
    expect(existsSync(final.replace(/\.ts$/, '.jpg'))).toBe(true);
    expect(existsSync(join(config.workDir, '7'))).toBe(false);

    // 変換の呼び出し：tsreplaceの一括。固定の引数が入っている
    const tsreplace = calls().find((c) => c.tool === 'tsreplace');
    expect(tsreplace?.argv).toContain('-e');
    expect(tsreplace?.argv).toContain(nvencc);
    expect(tsreplace?.argv.join(' ')).toContain('--avsync forcecfr');
    expect(tsreplace?.argv.join(' ')).toContain('--vpp-bwdif mode=bob,order=tff');
    expect(tsreplace?.argv.join(' ')).toContain('--qvbr 36');
    expect(calls().some((c) => c.tool === 'nvencc')).toBe(false);

    // 登録依頼（jobIdは対象から決まる）
    expect(registry.add).toHaveBeenCalledTimes(1);
    const [name, body, options] = registry.add.mock.calls[0] as unknown as [
      string,
      { kind: string; mediaId: number; result: unknown },
      { jobId: string },
    ];
    expect(name).toBe('registry');
    expect(body).toMatchObject({ kind: 'register-converted', mediaId: 7, result: { path: final } });
    expect(options.jobId).toBe('registry-7');

    // 進み具合と、段階ごとの秒数
    expect(stagesOf(j)).toEqual(['extracting', 'extracting', 'encoding', 'verifying']);
    expect(result.metrics).toMatchObject({ mode: 'batch', attempt: 1, outputTei: 0 });
    expect(Object.keys(result.metrics.stageSeconds as object)).toEqual(
      expect.arrayContaining([
        'prepare',
        'extract',
        'inspect-source',
        'encode',
        'verify',
        'thumbnail',
        'place',
        'register',
      ]),
    );
    // 外部コマンドの出力はジョブのログにそのまま残る
    const log = readFileSync(join(config.logDir, 'jobs', 'convert-7.log'), 'utf8');
    expect(log).toContain('$ ');
    expect(log).toContain('tsreplace');
  });

  describe('暗号を解けていない録画', () => {
    it('映像と音声の先頭の過半が暗号のままなら、変換に進まず、再試行しない失敗にする', async () => {
      source = buildTs({
        videoPackets: 800,
        audioPackets: 200,
        dataPackets: 100,
        scrambledVideo: true,
      });
      setRecord();
      const j = job();
      const error: unknown = await runConvert(deps(), payload(), j).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(UnrecoverableError);
      expect(isUndecodedFailure((error as Error).message)).toBe(true);
      // 変換の道具は1度も呼ばない。登録もしない。作業領域は片づく
      expect(calls().some((c) => c.tool === 'tsreplace' || c.tool === 'nvencc')).toBe(false);
      expect(registry.add).not.toHaveBeenCalled();
      expect(stagesOf(j)).not.toContain('encoding');
      expect(existsSync(join(config.workDir, '7'))).toBe(false);
    });

    it('暗号のままの先頭が少しだけ（受信の乱れ、録り始めの鍵待ち）なら、これまでどおり変換する', async () => {
      const clean = buildTs({ videoPackets: 800, audioPackets: 200, dataPackets: 100 });
      // 映像のPESの先頭のうち10個を、暗号のままの形にする（映像と音声の先頭125個のうち8%）
      let damaged = 0;
      for (let at = 0; at + 188 <= clean.length && damaged < 10; at += 188) {
        const pid = (((clean[at + 1] ?? 0) & 0x1f) << 8) | (clean[at + 2] ?? 0);
        if (pid !== 0x111 || ((clean[at + 1] ?? 0) & 0x40) === 0) continue;
        clean[at + 4] = 0x9a;
        clean[at + 5] = 0x3c;
        clean[at + 6] = 0x77;
        damaged += 1;
      }
      expect(damaged).toBe(10);
      source = clean;
      setRecord();
      const result = await runConvert(deps(), payload(), job());
      expect(result.metrics).toMatchObject({ sourceUndecodedPusi: 10 });
      expect(calls().some((c) => c.tool === 'tsreplace')).toBe(true);
    });

    it('終わりが暗号のままで元の再生時間を読めないなら、半分未満でも、変換に進まず、再試行しない失敗にする', async () => {
      const ts = buildTs({ videoPackets: 3200, audioPackets: 800, dataPackets: 100 });
      // 映像のPESの先頭を、終わりから120個、暗号のままの形にする（録画の途中から最後まで解けなかった形）
      let damaged = 0;
      let mediaPusi = 0;
      for (let at = ts.length - 188; at >= 0; at -= 188) {
        const pid = (((ts[at + 1] ?? 0) & 0x1f) << 8) | (ts[at + 2] ?? 0);
        if ((pid !== 0x111 && pid !== 0x112) || ((ts[at + 1] ?? 0) & 0x40) === 0) continue;
        mediaPusi += 1;
        if (pid !== 0x111 || damaged >= 120) continue;
        ts[at + 4] = 0x9a;
        ts[at + 5] = 0x3c;
        ts[at + 6] = 0x77;
        damaged += 1;
      }
      expect(damaged).toBe(120);
      expect(damaged / mediaPusi).toBeLessThan(0.5);
      source = ts;
      setRecord();
      // ffprobeは、終わりが暗号のままの録画の再生時間をN/A（durationなし）で返す
      const noDuration = JSON.parse(probeJson({ codec: 'mpeg2video', fps: '30000/1001' })) as {
        format: object;
      };
      noDuration.format = {};
      fake({ FAKE_FFPROBE_SRC: JSON.stringify(noDuration) });
      const j = job();
      const error: unknown = await runConvert(deps(), payload(), j).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(UnrecoverableError);
      expect(isUndecodedFailure((error as Error).message)).toBe(true);
      expect(calls().some((c) => c.tool === 'tsreplace' || c.tool === 'nvencc')).toBe(false);
      expect(stagesOf(j)).not.toContain('encoding');
    });
  });

  describe('暗号のまま録られた録画の解き直し（docs/design/paid-channels-remote-card.md §6）', () => {
    const scrambled = () =>
      buildTs({ videoPackets: 800, audioPackets: 200, dataPackets: 100, scrambledVideo: true });
    const clean = () => buildTs({ videoPackets: 800, audioPackets: 200, dataPackets: 100 });
    /** 作り物の解き直し。渡した中身をdestに書く（nullなら頼めない） */
    const redecodeTo = (decoded: Buffer | null) =>
      vi.fn(async (request: { src: string; dest: string; onBytes?: (bytes: number) => void }) => {
        if (decoded === null) return false;
        request.onBytes?.(decoded.length);
        await writeFile(request.dest, decoded);
        return true;
      });
    /** 残した番組の写し（保存先のファイル）を、暗号のままの中身で置く */
    const scrambledCopy = async () => {
      const relPath = '日テレ１/2026/11/327380104010752-1793983367-broadcast.ts';
      const storagePath = join(config.archiveRoot, 'main');
      await mkdir(join(storagePath, '日テレ１/2026/11'), { recursive: true });
      await writeFile(join(storagePath, relPath), source, { mode: 0o640 });
      const file = join(storagePath, relPath);
      return {
        file,
        archiveCopy: {
          kind: 'file' as const,
          storageId: 2,
          storagePath,
          relPath,
          expectedSizeBytes: source.length,
        },
      };
    };

    it('全録の記録が暗号のままなら、作業領域の中で解き直してから変換する。保存先には変換済みのほかに何も置かない', async () => {
      source = scrambled();
      setRecord();
      const redecode = redecodeTo(clean());
      const j = job();
      const result = await runConvert(deps({ redecode }), payload(), j);
      expect(redecode).toHaveBeenCalledTimes(1);
      expect(result.metrics).toMatchObject({ sourceUndecodedPusi: 0 });
      expect(result.metrics.stageSeconds).toHaveProperty('redecode');
      expect(registry.add).toHaveBeenCalledTimes(1);
      // 解き直している間は、extractingのまま印を付けて知らせる。済んだら確認（100）に戻す
      const progress = j.updateProgress.mock.calls.map((c) => (c as unknown[])[0]);
      expect(progress).toContainEqual({ stage: 'extracting', redecoding: true, percent: 0 });
      expect(progress.filter((p) => (p as { percent?: number }).percent === 100)).toHaveLength(2);
      const placed = await readdir(join(config.archiveRoot, 'main'), { recursive: true });
      expect(
        placed.filter((name) => name.includes('scrambled') || name.includes('partial')),
      ).toEqual([]);
    });

    it('元が残した番組の写しなら、解き直したもので写しを置き換え、暗号のままの元は隣に残す', async () => {
      source = scrambled();
      setRecord();
      const { file, archiveCopy } = await scrambledCopy();
      const decoded = clean();
      await runConvert(deps({ redecode: redecodeTo(decoded) }), payload({ archiveCopy }), job());
      expect(readFileSync(file).equals(decoded)).toBe(true);
      expect(readFileSync(`${file}.scrambled.bak`).equals(source)).toBe(true);
      expect((await stat(file)).mode & 0o777).toBe(0o640);
      expect(existsSync(`${file}.decoded.partial`)).toBe(false);
      expect(registry.add).toHaveBeenCalledTimes(1);
    });

    it('先頭は解けていて終わりが暗号のまま（再生時間を読めない）録画も、解き直す', async () => {
      const ts = buildTs({ videoPackets: 3200, audioPackets: 800, dataPackets: 100 });
      const decoded = Buffer.from(ts);
      let damaged = 0;
      for (let at = ts.length - 188; at >= 0 && damaged < 120; at -= 188) {
        const pid = (((ts[at + 1] ?? 0) & 0x1f) << 8) | (ts[at + 2] ?? 0);
        if (pid !== 0x111 || ((ts[at + 1] ?? 0) & 0x40) === 0) continue;
        ts.set([0x9a, 0x3c, 0x77], at + 4);
        damaged += 1;
      }
      source = ts;
      setRecord();
      const withDuration = process.env.FAKE_FFPROBE_SRC ?? '';
      const noDuration = JSON.parse(withDuration) as { format: object };
      noDuration.format = {};
      fake({ FAKE_FFPROBE_SRC: JSON.stringify(noDuration) });
      const redecode = vi.fn(async (request: { dest: string }) => {
        await writeFile(request.dest, decoded);
        // 解けたあとは、ffprobeが再生時間を読める
        fake({ FAKE_FFPROBE_SRC: withDuration });
        return true;
      });
      const result = await runConvert(deps({ redecode }), payload(), job());
      expect(redecode).toHaveBeenCalledTimes(1);
      expect(result.metrics).toMatchObject({ sourceUndecodedPusi: 0 });
    });

    it('解き直しても暗号が残る（契約がない）なら、再試行しない失敗にし、写しは置き換えない', async () => {
      source = scrambled();
      setRecord();
      const { file, archiveCopy } = await scrambledCopy();
      const j = job();
      const error: unknown = await runConvert(
        deps({ redecode: redecodeTo(scrambled()) }),
        payload({ archiveCopy }),
        j,
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(UnrecoverableError);
      expect(isUndecodedFailure((error as Error).message)).toBe(true);
      expect(readFileSync(file).equals(source)).toBe(true);
      expect(existsSync(`${file}.scrambled.bak`)).toBe(false);
      expect(stagesOf(j)).not.toContain('encoding');
      expect(existsSync(join(config.workDir, '7'))).toBe(false);
    });

    it('一部だけ解けた（暗号がまとまって残る）ものでは、写しを置き換えない', async () => {
      source = scrambled();
      setRecord();
      const { file, archiveCopy } = await scrambledCopy();
      // 映像の先頭の100個が暗号のまま残る（映像と音声の先頭の半分未満）
      const partly = buildTs({ videoPackets: 3200, audioPackets: 800, dataPackets: 100 });
      source = buildTs({
        videoPackets: 3200,
        audioPackets: 800,
        dataPackets: 100,
        scrambledVideo: true,
      });
      await writeFile(file, source);
      let damaged = 0;
      for (let at = 0; at + 188 <= partly.length && damaged < 100; at += 188) {
        const pid = (((partly[at + 1] ?? 0) & 0x1f) << 8) | (partly[at + 2] ?? 0);
        if (pid !== 0x111 || ((partly[at + 1] ?? 0) & 0x40) === 0) continue;
        partly.set([0x9a, 0x3c, 0x77], at + 4);
        damaged += 1;
      }
      expect(damaged).toBe(100);
      await runConvert(
        deps({ redecode: redecodeTo(partly) }),
        payload({ archiveCopy: { ...archiveCopy, expectedSizeBytes: source.length } }),
        job(),
      );
      expect(readFileSync(file).equals(source)).toBe(true);
      expect(existsSync(`${file}.scrambled.bak`)).toBe(false);
    });

    it('解き直しを頼めないなら、再試行しない失敗にする', async () => {
      source = scrambled();
      setRecord();
      const error: unknown = await runConvert(
        deps({ redecode: redecodeTo(null) }),
        payload(),
        job(),
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(UnrecoverableError);
      expect(isUndecodedFailure((error as Error).message)).toBe(true);
    });

    it('解き直しが途中で終わった（大きさが合わない、失敗した）ら、再試行する失敗にする。文は「暗号を解けていない」のまま', async () => {
      source = scrambled();
      setRecord();
      const short: unknown = await runConvert(
        deps({ redecode: redecodeTo(clean().subarray(0, 188 * 10)) }),
        payload(),
        job(),
      ).catch((e: unknown) => e);
      expect(short).toBeInstanceOf(Error);
      expect(short).not.toBeInstanceOf(UnrecoverableError);
      expect(isUndecodedFailure((short as Error).message)).toBe(true);
      const failed: unknown = await runConvert(
        deps({ redecode: vi.fn(() => Promise.reject(new Error('cat が失敗した'))) }),
        payload(),
        job(),
      ).catch((e: unknown) => e);
      expect(failed).not.toBeInstanceOf(UnrecoverableError);
      expect(isUndecodedFailure((failed as Error).message)).toBe(true);
    });

    it('暗号が残っていない録画では、解き直しを頼まない', async () => {
      const redecode = redecodeTo(clean());
      await runConvert(deps({ redecode }), payload(), job());
      expect(redecode).not.toHaveBeenCalled();
    });
  });

  it('切り出しが済んだら、元の検査（長くかかる）の前に、取り出しが済んだこと（extractingのまま100）を1回記録する', async () => {
    const j = job();
    await runConvert(deps(), payload(), j);
    const calls = j.updateProgress.mock.calls as unknown as [{ stage: string; percent?: number }][];
    expect(calls.map((c) => [c[0].stage, c[0].percent])).toEqual([
      ['extracting', undefined],
      ['extracting', 100],
      ['encoding', undefined],
      ['verifying', undefined],
    ]);
  });

  it('一括の方式（割合が付かない）でも、フレーム数から進み具合と残りの目安を記録する', async () => {
    // 元は2773.4秒 × 59.94コマ ≒ 166,236フレーム。30,000フレームで約18 %、残りは136,236 ÷ 600 ≒ 227秒
    fake({ FAKE_BATCH_PROGRESS_LINE: '30000 frames: 600.00 fps, 2451 kb/s, GPU 20%, VE 40%' });
    const j = job();
    await runConvert(deps(), payload(), j);
    const encoding = recordedPercents(j);
    expect(encoding).toHaveLength(1);
    expect(encoding[0]?.percent).toBeGreaterThan(17.9);
    expect(encoding[0]?.percent).toBeLessThan(18.2);
    expect(encoding[0]?.etaSec).toBeGreaterThan(225);
    expect(encoding[0]?.etaSec).toBeLessThan(229);
  });

  it('進み具合の記録は間隔を空ける（5秒に1回）', async () => {
    let clock = 1_000_000;
    const j = job();
    // 変換の途中の行を3つ出すfake。時計は呼ばれるたびに1秒進む
    fake({
      FAKE_BATCH_PROGRESS_LINE: [
        '10000 frames: 600.00 fps',
        '20000 frames: 600.00 fps',
        '30000 frames: 600.00 fps',
      ].join('\n'),
    });
    await runConvert({ ...deps(), now: () => (clock += 1_000) }, payload(), j);
    const encoding = recordedPercents(j);
    // 3行が連続して届くので、最初の1行のみ記録される
    expect(encoding).toHaveLength(1);
  });

  it('再試行（2回目）は2段階（-r）に切り替える', async () => {
    await runConvert(deps(), payload(), job(1));
    const tools = calls().map((c) => c.tool);
    expect(tools).toContain('nvencc');
    const replace = calls().find((c) => c.tool === 'tsreplace');
    expect(replace?.argv).toContain('-r');
    expect(replace?.argv).not.toContain('-e');
    const encode = calls().find((c) => c.tool === 'nvencc');
    expect(encode?.argv.slice(-2)[0]).toBe('-o');
  });

  describe('元の映像の読み取りで止まったとき', () => {
    /** NVEncCの引数。一括はtsreplaceの -eの後ろ、2段階はnvenccの呼び出し */
    const encoderArgs = () =>
      (
        calls().find((c) => c.tool === 'nvencc') ?? calls().find((c) => c.tool === 'tsreplace')
      )?.argv.join(' ') ?? '';
    const jobLog = () => readFileSync(join(config.logDir, 'jobs', 'convert-7.log'), 'utf8');

    it('既定（auto）の初めての試行はavhw（NVDEC）で読み、metricsに残す', async () => {
      const result = await runConvert(deps(), payload(), job());
      expect(encoderArgs()).not.toContain('--avsw');
      expect(result.metrics).toMatchObject({ decoder: 'avhw' });
    });

    it('avhwの読み取りが止まったら、止まった理由の行が失敗の文に入る（統計の行より前）', async () => {
      fake({ FAKE_ENCODER_READ_FAIL: 'avhw' });
      const error = await runConvert(deps(), payload(), job()).catch((e: unknown) => e as Error);
      expect(error).toBeInstanceOf(Error);
      expect(encoderArgs()).not.toContain('--avsw');
      const lines = (error as Error).message.split('\n');
      expect(lines[0]).toMatch(/tsreplace が失敗した（終了コード1）/);
      const reason = lines.findIndex((l) => l.includes('Error in reader'));
      const stats = lines.findIndex((l) => l.startsWith('[stats]'));
      expect(reason).toBeGreaterThan(0);
      expect(lines.some((l) => l.includes('Break in task'))).toBe(true);
      expect(stats).toBeGreaterThan(reason);
      expect(isInputReadFailure((error as Error).message)).toBe(true);
      expect(isGpuInputReadFailure((error as Error).message)).toBe(true);
      expect(registry.add).not.toHaveBeenCalled();
    });

    it('次の試行（前の失敗がavhwの読み取り）はavswで読み、ジョブのログに1行書く', async () => {
      fake({ FAKE_ENCODER_READ_FAIL: 'avhw' });
      const first = await runConvert(deps(), payload(), job()).catch((e: unknown) => e as Error);
      await rm(logFile, { force: true });

      const second = job(1);
      const result = await runConvert(
        deps(),
        payload(),
        Object.assign(second, { previousError: (first as Error).message }),
      );
      expect(encoderArgs()).toContain('--avsw');
      // インターレース解除（bwdif）の引数はそのまま
      expect(encoderArgs()).toContain('--vpp-bwdif mode=bob,order=tff');
      expect(registry.add).toHaveBeenCalledTimes(1);
      expect(result.metrics).toMatchObject({ mode: 'two-stage', decoder: 'avsw' });
      const notes = jobLog()
        .split('\n')
        .filter((l) => l.includes('で読む'));
      expect(notes).toEqual(['# 前の変換が元の映像の読み取りで止まったため、CPU（--avsw）で読む']);
    });

    it('画面の「やり直し」で積み直したジョブ（payload.inputReadFailed）は、最初の試行からavsw', async () => {
      fake({ FAKE_ENCODER_READ_FAIL: 'avhw' });
      const result = await runConvert(deps(), payload({ inputReadFailed: true }), job(0));
      expect(encoderArgs()).toContain('-e');
      expect(encoderArgs()).toContain('--avsw');
      expect(result.metrics).toMatchObject({ mode: 'batch', decoder: 'avsw' });
    });

    it('avswで読んで止まった失敗のあとは、avhwに戻る（同じ読み方を繰り返さない）', async () => {
      fake({ FAKE_ENCODER_READ_FAIL: 'avsw' });
      const first = await runConvert(
        deps({ config: { ...config, decoder: 'avsw' } }),
        payload(),
        job(),
      ).catch((e: unknown) => e as Error);
      expect(isInputReadFailure((first as Error).message)).toBe(true);
      expect(isGpuInputReadFailure((first as Error).message)).toBe(false);
      await rm(logFile, { force: true });

      const result = await runConvert(
        deps(),
        payload(),
        Object.assign(job(1), { previousError: (first as Error).message }),
      );
      expect(encoderArgs()).not.toContain('--avsw');
      expect(result.metrics).toMatchObject({ decoder: 'avhw' });
    });

    it('読み取りの失敗でない前の失敗では、読み方を変えない', async () => {
      const result = await runConvert(
        deps(),
        payload(),
        Object.assign(job(1), { previousError: '変換の検証に合格しなかった：長さ' }),
      );
      expect(encoderArgs()).not.toContain('--avsw');
      expect(result.metrics).toMatchObject({ decoder: 'avhw' });
    });

    it('インターレース解除がbobのときは、読み取りの失敗のあともavhwのまま（bobはNVDECの機能）', async () => {
      const bob = payload();
      bob.profileSnapshot = { ...bob.profileSnapshot, deinterlace: 'bob' };
      const result = await runConvert(
        deps(),
        { ...bob, inputReadFailed: true },
        Object.assign(job(1), { previousError: 'INPUT: Error in reader: undefined behavior..' }),
      );
      expect(encoderArgs()).not.toContain('--avsw');
      expect(result.metrics).toMatchObject({ decoder: 'avhw' });
    });

    it('設定でデコーダーを固定しているときは、その指定を優先する', async () => {
      fake({ FAKE_ENCODER_READ_FAIL: 'avhw' });
      const forced = deps({ config: { ...config, decoder: 'avhw' } });
      await expect(runConvert(forced, payload({ inputReadFailed: true }), job(0))).rejects.toThrow(
        /Error in reader/,
      );
      expect(encoderArgs()).not.toContain('--avsw');
    });

    it('avswに固定しているときは、最初からavswで読み、metricsに残す', async () => {
      const forced = deps({ config: { ...config, decoder: 'avsw' } });
      const result = await runConvert(forced, payload(), job(0));
      expect(encoderArgs()).toContain('--avsw');
      expect(result.metrics).toMatchObject({ decoder: 'avsw' });
    });
  });

  describe('止める合図（変換の取り消し、workerの停止）', () => {
    let pidFile: string;
    const pids = () =>
      existsSync(pidFile)
        ? readFileSync(pidFile, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => Number(line))
        : [];
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const until = async (condition: () => boolean, ms = 10_000) => {
      const deadline = Date.now() + ms;
      while (!condition()) {
        if (Date.now() > deadline) throw new Error('待ち時間を超えた');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };

    beforeEach(() => {
      pidFile = join(root, 'pids');
      fake({ FAKE_PID_FILE: pidFile });
    });
    afterEach(() => {
      // 失敗したテストで残ったプロセスを片づける
      for (const pid of pids()) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // すでにない
        }
      }
    });

    it('変換の途中で止めると、外部コマンド（子のプロセスも）が終わり、作業領域が消え、何も置かず登録も頼まない', async () => {
      fake({ FAKE_TSREPLACE: 'hang' });
      const controller = new AbortController();
      const running = runConvert(deps({ signal: controller.signal }), payload(), job());
      const settled = running.then(
        () => 'done',
        (error: unknown) => error,
      );
      // 変換の道具が起動し、作業領域に切り出したファイルがあるところまで待つ
      await until(() => pids().length === 2);
      expect(existsSync(join(config.workDir, '7', 'src.ts'))).toBe(true);
      expect(pids().every(alive)).toBe(true);

      controller.abort();
      const error = await settled;
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBe('done');
      // 戻ってきた時点で、変換の道具と子のプロセスは残っていない
      await until(() => pids().every((pid) => !alive(pid)), 2_000);
      expect(existsSync(join(config.workDir, '7'))).toBe(false);
      expect(registry.add).not.toHaveBeenCalled();
      expect(await readdir(join(config.archiveRoot, 'main'))).toEqual([]);
    });

    it('SIGTERMを聞かない道具も、猶予のあとで強制的に終わらせる', async () => {
      fake({ FAKE_TSREPLACE: 'hang', FAKE_IGNORE_TERM: '1' });
      const controller = new AbortController();
      const settled = runConvert(deps({ signal: controller.signal }), payload(), job()).then(
        () => 'done',
        (error: unknown) => error,
      );
      await until(() => pids().length === 2);
      controller.abort();
      // 猶予は10秒（KILL_GRACE_MS）。それまではSIGTERMを無視して生きている
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(alive(pids()[0] ?? 0)).toBe(true);
      expect(await settled).toBeInstanceOf(Error);
      expect(pids().every((pid) => !alive(pid))).toBe(true);
      expect(existsSync(join(config.workDir, '7'))).toBe(false);
    }, 30_000);

    it('切り出しの前に止められていれば、外部コマンドを起こさず、作業領域も残さない', async () => {
      const controller = new AbortController();
      controller.abort();
      await expect(
        runConvert(deps({ signal: controller.signal }), payload(), job()),
      ).rejects.toThrow();
      expect(calls().filter((c) => c.tool !== 'ffprobe')).toEqual([]);
      expect(existsSync(join(config.workDir, '7'))).toBe(false);
      expect(registry.add).not.toHaveBeenCalled();
    });
  });

  describe('途切れた変換の取り出しを省く', () => {
    const workDir = () => join(config.workDir, '7');
    const hang = async () => {
      // 変換の途中（取り出しが済んだあと）でworkerが止められた状態を作る
      fake({ FAKE_TSREPLACE: 'hang', FAKE_IGNORE_TERM: '', FAKE_PID_FILE: join(root, 'pids') });
      const controller = new AbortController();
      const settled = runConvert(
        deps({ signal: controller.signal, keepWorkOnAbort: () => true }),
        payload(),
        job(),
      ).then(
        () => 'done',
        (error: unknown) => error,
      );
      const deadline = Date.now() + 10_000;
      while (!existsSync(join(root, 'pids'))) {
        if (Date.now() > deadline) throw new Error('待ち時間を超えた');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      controller.abort();
      expect(await settled).toBeInstanceOf(Error);
      fake({ FAKE_TSREPLACE: 'ok' });
    };

    it('workerの停止で中断しても、取り出しが済んでいれば作業領域（元のファイルと印）を残し、次の試行は取り出さずに続けて通る', async () => {
      await hang();
      expect(existsSync(join(workDir(), 'src.ts'))).toBe(true);
      expect(existsSync(join(workDir(), 'extracted.json'))).toBe(true);
      // 変換の途中の成果は残っていても使わない
      const streamsBefore = mock.streamRequests;
      expect(streamsBefore).toBe(1);

      const second = job(0);
      const result = await runConvert(deps(), payload(), second);
      expect(mock.streamRequests).toBe(streamsBefore);
      expect(result.sizeBytes).toBeGreaterThan(0);
      expect(registry.add).toHaveBeenCalledTimes(1);
      // 取り出しの割合は出さず、元の検査から進む
      const extracting = (
        second.updateProgress.mock.calls as unknown as [{ stage: string; percent?: number }][]
      )
        .map((c) => c[0])
        .filter((p) => p.stage === 'extracting' && p.percent !== undefined);
      expect(extracting.map((p) => p.percent)).toEqual([100]);
      expect(stagesOf(second)).toContain('verifying');
      // 終わったら片づける（印も消える）
      expect(existsSync(workDir())).toBe(false);
    });

    it('keepWorkOnAbortが偽（利用者の取り消し）なら、中断したとき作業領域を片づける', async () => {
      fake({ FAKE_TSREPLACE: 'hang', FAKE_IGNORE_TERM: '', FAKE_PID_FILE: join(root, 'pids') });
      const controller = new AbortController();
      const settled = runConvert(
        deps({ signal: controller.signal, keepWorkOnAbort: () => false }),
        payload(),
        job(),
      ).then(
        () => 'done',
        (error: unknown) => error,
      );
      const deadline = Date.now() + 10_000;
      while (!existsSync(join(root, 'pids'))) {
        if (Date.now() > deadline) throw new Error('待ち時間を超えた');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      controller.abort();
      expect(await settled).toBeInstanceOf(Error);
      expect(existsSync(workDir())).toBe(false);
    });

    it('変換が失敗したときは作業領域を片づける（中断ではないので残さない）', async () => {
      fake({ FAKE_TSREPLACE: 'fail' });
      await expect(
        runConvert(deps({ keepWorkOnAbort: () => true }), payload(), job()),
      ).rejects.toThrow();
      expect(existsSync(workDir())).toBe(false);
    });

    it('GPUを見失って止まったときは、待ちに戻して立て直しを頼み、作業領域を残す（次の試行は取り出さずに通る）', async () => {
      fake({ FAKE_ENCODER_GPU_LOST: '1' });
      const onGpuLost = vi.fn();
      const error = await runConvert(deps({ onGpuLost }), payload(), job()).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(RetryLater);
      expect((error as RetryLater).delayMs).toBe(GPU_LOST_RETRY_MS);
      expect((error as RetryLater).message).toContain('CUDA_ERROR_NO_DEVICE');
      expect(onGpuLost).toHaveBeenCalledTimes(1);
      expect(onGpuLost.mock.calls[0]?.[0]).toContain('cuInit error');
      expect(registry.add).not.toHaveBeenCalled();
      expect(existsSync(join(workDir(), 'src.ts'))).toBe(true);
      expect(existsSync(join(workDir(), 'extracted.json'))).toBe(true);

      // 立て直したあと：GPUが戻っていれば、取り出しを省いて変換が通る
      fake({ FAKE_ENCODER_GPU_LOST: '' });
      const streamsBefore = mock.streamRequests;
      const result = await runConvert(deps(), payload(), job(0));
      expect(mock.streamRequests).toBe(streamsBefore);
      expect(result.sizeBytes).toBeGreaterThan(0);
      expect(existsSync(workDir())).toBe(false);
    });

    it('GPUを見失った失敗は、2段階の方式でも待ちに戻す（読み取りの失敗にしない）', async () => {
      fake({ FAKE_ENCODER_GPU_LOST: '1' });
      const error = await runConvert(deps(), payload(), job(1)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RetryLater);
    });

    it('GPUを見失った失敗の文は、元の映像の読み取りの失敗とは見なさない（CPUに切り替えない）', async () => {
      fake({ FAKE_ENCODER_GPU_LOST: '1' });
      const error = await runConvert(deps(), payload(), job()).catch((e: unknown) => e);
      expect(isGpuInputReadFailure((error as Error).message)).toBe(false);
    });

    it('印がない（取り出しの途中で途切れた）src.tsは使わず、取り出し直す', async () => {
      await mkdir(workDir(), { recursive: true });
      await writeFile(join(workDir(), 'src.ts'), source);
      await runConvert(deps(), payload(), job());
      expect(mock.streamRequests).toBe(1);
      expect(registry.add).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['別の記録（recordId）', { recorder: RECORDER, recordId: RECORD_ID + 1 }],
      ['別の記録（recorder）', { recorder: 'ch_other', recordId: RECORD_ID }],
      ['印の大きさが今の記録と違う', { recorder: RECORDER, recordId: RECORD_ID, size: 1 }],
    ])('%sの印なら使わず、取り出し直す', async (_label, over) => {
      await mkdir(workDir(), { recursive: true });
      await writeFile(join(workDir(), 'src.ts'), source);
      await writeFile(
        join(workDir(), 'extracted.json'),
        JSON.stringify({ size: source.length, ...over }),
      );
      await runConvert(deps(), payload(), job());
      expect(mock.streamRequests).toBe(1);
    });

    it('src.tsの大きさが印と違えば（途中で途切れた）、取り出し直す', async () => {
      await mkdir(workDir(), { recursive: true });
      await writeFile(join(workDir(), 'src.ts'), source.subarray(0, source.length - 188));
      await writeFile(
        join(workDir(), 'extracted.json'),
        JSON.stringify({ recorder: RECORDER, recordId: RECORD_ID, size: source.length }),
      );
      await runConvert(deps(), payload(), job());
      expect(mock.streamRequests).toBe(1);
    });

    it('記録の大きさが変わっていたら（上書き直後など）、使わず取り出し直す', async () => {
      await mkdir(workDir(), { recursive: true });
      await writeFile(join(workDir(), 'src.ts'), source.subarray(0, source.length - 188));
      await writeFile(
        join(workDir(), 'extracted.json'),
        JSON.stringify({
          recorder: RECORDER,
          recordId: RECORD_ID,
          size: source.length - 188,
        }),
      );
      await runConvert(deps(), payload(), job());
      expect(mock.streamRequests).toBe(1);
    });

    it('印のない作業領域の変換後のファイルは、取り出し直すときに消える', async () => {
      await mkdir(workDir(), { recursive: true });
      await writeFile(join(workDir(), 'out.ts'), 'stale');
      await runConvert(deps(), payload(), job());
      expect(existsSync(workDir())).toBe(false);
      expect(calls().some((c) => c.tool === 'tsreplace')).toBe(true);
    });
  });

  it('設定で方式を固定できる', async () => {
    await runConvert(deps({ config: { ...config, mode: 'two-stage' } }), payload(), job(0));
    expect(calls().find((c) => c.tool === 'tsreplace')?.argv).toContain('-r');
  });

  it.each(['batch', 'two-stage'] as const)(
    '標準エラーにCHECKPTS: Not implmented yet! が出ても、終了コードが0なら失敗にしない（%s）',
    async (mode) => {
      fake({ FAKE_STDERR_NOISE: '1' });
      const result = await runConvert(deps({ config: { ...config, mode } }), payload(), job());
      expect(result.metrics.mode).toBe(mode);
      expect(registry.add).toHaveBeenCalledTimes(1);
      // 出力はジョブのログに残る
      expect(readFileSync(join(config.logDir, 'jobs', 'convert-7.log'), 'utf8')).toContain(
        'CHECKPTS: Not implmented yet!',
      );
    },
  );

  it('tsreplaceが失敗したら例外にする（試行回数を使って再試行される）', async () => {
    fake({ FAKE_TSREPLACE: 'fail' });
    await expect(runConvert(deps(), payload(), job())).rejects.toThrow(/tsreplace が失敗した/);
    expect(registry.add).not.toHaveBeenCalled();
    expect(existsSync(join(config.workDir, '7'))).toBe(false);
  });

  describe('ソフトウェアへの切り替え（番組ごと。再試行を使い切る最後の試行だけ）', () => {
    const software = createSoftwareEncoder(fakeBin('ffmpeg'));
    const withFallback = () => deps({ fallbackEncoder: software });
    const last = (attemptsMade: number) => ({ ...job(attemptsMade), maxAttempts: 3 });
    // 一括はtsreplaceの-eの先、2段階はエンコーダーを直に呼ぶ
    const usedNvenc = () =>
      calls().some(
        (c) => c.tool === 'nvencc' || (c.tool === 'tsreplace' && c.argv.includes(nvencc)),
      );
    const usedSoftware = () => calls().some((c) => c.argv.includes('libx265'));

    it('最後の試行では、ソフトウェア（ffmpegのlibx265）で変換し、metricsに残す', async () => {
      const result = await runConvert(withFallback(), payload(), last(2));
      expect(usedSoftware()).toBe(true);
      expect(usedNvenc()).toBe(false);
      expect(result.metrics).toMatchObject({
        encoder: 'software',
        decoder: 'software',
        softwareFallback: true,
        hardwareEncoder: 'nvenc',
      });
    });

    it.each([0, 1])('最後より前（%s回失敗）の試行は、ハードウェアのまま', async (made) => {
      const result = await runConvert(withFallback(), payload(), last(made));
      expect(usedNvenc()).toBe(true);
      expect(usedSoftware()).toBe(false);
      expect(result.metrics).toMatchObject({ encoder: 'nvenc' });
      expect(result.metrics).not.toHaveProperty('softwareFallback');
    });

    it('切り替えが切（fallbackEncoderがない）なら、最後でも切り替えない', async () => {
      await runConvert(deps(), payload(), last(2));
      expect(usedNvenc()).toBe(true);
      expect(usedSoftware()).toBe(false);
    });

    it('試行の上限が分からなければ、切り替えない', async () => {
      await runConvert(withFallback(), payload(), job(2));
      expect(usedNvenc()).toBe(true);
      expect(usedSoftware()).toBe(false);
    });

    it('もとのエンコーダーがソフトウェアなら、切り替えは起きない', async () => {
      const result = await runConvert(
        deps({ encoder: software, fallbackEncoder: software }),
        payload(),
        last(2),
      );
      expect(result.metrics).toMatchObject({ encoder: 'software' });
      expect(result.metrics).not.toHaveProperty('softwareFallback');
    });

    it('ソフトウェアのときは、読み取りの失敗のあとでもavswに切り替える指定を付けず、decoderはsoftwareと記録する', async () => {
      const result = await runConvert(
        deps({ encoder: software }),
        payload({ inputReadFailed: true }),
        job(),
      );
      expect(calls().some((c) => c.argv.includes('--avsw'))).toBe(false);
      expect(result.metrics).toMatchObject({ encoder: 'software', decoder: 'software' });
    });
  });

  it('一括が失敗しても、2段階なら通る', async () => {
    fake({ FAKE_TSREPLACE: 'fail-batch' });
    await expect(runConvert(deps(), payload(), job(0))).rejects.toThrow();
    await expect(runConvert(deps(), payload(), job(1))).resolves.toMatchObject({
      metrics: { mode: 'two-stage' },
    });
  });

  it('再生時間が1秒を超えてずれたら、置かずに失敗する', async () => {
    fake({ FAKE_FFPROBE_OUT: probeJson({ duration: 2700 }) });
    await expect(runConvert(deps(), payload(), job())).rejects.toThrow(
      /変換の検証に合格しなかった.*秒ずれている/,
    );
    expect(await readdir(join(config.archiveRoot, 'main'))).toEqual([]);
  });

  it('出力にTEIが残っていたら失敗する', async () => {
    fake({ FAKE_TSREPLACE_KEEP_TEI: '1' });
    await expect(runConvert(deps(), payload(), job())).rejects.toThrow(/TEI/);
  });

  it('映像がHEVCでなければ失敗する', async () => {
    fake({ FAKE_FFPROBE_OUT: probeJson({ codec: 'mpeg2video' }) });
    await expect(runConvert(deps(), payload(), job())).rejects.toThrow(/HEVCでない/);
  });

  it('全編デコードの設定があれば、映像のエラーで失敗し、なければ合格する', async () => {
    fake({ FAKE_FFMPEG_ERRORS: '3' });
    await expect(
      runConvert(deps({ config: { ...config, fullDecodeCheck: true } }), payload(), job()),
    ).rejects.toThrow(/デコードエラーが3行/);
    fake({ FAKE_FFMPEG_ERRORS: '0' });
    await expect(
      runConvert(deps({ config: { ...config, fullDecodeCheck: true } }), payload(), job()),
    ).resolves.toMatchObject({
      metrics: { videoDecodeErrors: 0 },
    });
  });

  it('サムネイルが作れなくても変換は合格する', async () => {
    fake({ FAKE_FFMPEG_THUMB_FAIL: '1' });
    const result = await runConvert(deps(), payload(), job());
    expect(result.thumbnailPath).toBeNull();
  });

  it('記録がまだ書かれている間は、あとでやり直す', async () => {
    setRecord({ recording: true });
    await expect(runConvert(deps(), payload(), job())).rejects.toBeInstanceOf(RetryLater);
    expect(mock.streamRequests).toBe(0);
  });

  it('記録がリングから消えていたら、やり直さず失敗にする', async () => {
    mock.recorders.clear();
    mock.addRecorder({
      name: RECORDER,
      serviceId: 1040,
      networkId: 32738,
      mirakcServiceId: 3273801040,
    });
    await expect(runConvert(deps(), payload(), job())).rejects.toBeInstanceOf(UnrecoverableError);
  });

  describe('残すの写しからの変換（archiveCopy）', () => {
    const copyOf = async (write = true) => {
      const relPath = '日テレ１/2026/11/327380104010752-1793983367-broadcast.ts';
      const storagePath = join(config.archiveRoot, 'main');
      if (write) {
        await mkdir(join(storagePath, '日テレ１/2026/11'), { recursive: true });
        await writeFile(join(storagePath, relPath), source);
      }
      return {
        kind: 'file' as const,
        storageId: 2,
        storagePath,
        relPath,
        expectedSizeBytes: source.length,
      };
    };
    const goneRecord = () => {
      mock.recorders.clear();
      mock.addRecorder({
        name: RECORDER,
        serviceId: 1040,
        networkId: 32738,
        mirakcServiceId: 3273801040,
      });
    };

    it('記録と写しの両方があれば、写しから変換する', async () => {
      const archiveCopy = await copyOf();
      const result = await runConvert(deps(), payload({ archiveCopy }), job());
      expect(result.sizeBytes).toBeGreaterThan(0);
      expect(mock.streamRequests).toBe(0);
    });

    it('記録がなく、写しがそろっていれば、写しから変換する', async () => {
      const archiveCopy = await copyOf();
      goneRecord();
      const result = await runConvert(deps(), payload({ archiveCopy }), job());
      expect(result.sizeBytes).toBeGreaterThan(0);
      expect(mock.streamRequests).toBe(0);
    });

    it('写しのファイルがなく記録があれば、記録から変換する', async () => {
      const archiveCopy = await copyOf(false);
      const result = await runConvert(deps(), payload({ archiveCopy }), job());
      expect(result.sizeBytes).toBeGreaterThan(0);
      expect(mock.streamRequests).toBe(1);
    });

    it('記録がなく、写しもなければ、やり直さず失敗にする', async () => {
      goneRecord();
      await expect(runConvert(deps(), payload(), job())).rejects.toThrow(
        /記録がリングから消えていた/,
      );
    });

    it('記録も写しのファイルもなければ、やり直さず失敗にする', async () => {
      const archiveCopy = await copyOf(false);
      goneRecord();
      const error = await runConvert(deps(), payload({ archiveCopy }), job()).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(UnrecoverableError);
      expect((error as Error).message).toContain('写しのファイルがない');
    });
  });

  it('作業領域の空きが足りなければ、あとでやり直す', async () => {
    setRecord({ size: 10 ** 15 });
    mock.streams.set(`${RECORDER}/${RECORD_ID}`, source);
    await expect(runConvert(deps(), payload({ expectedSizeBytes: 0 }), job())).rejects.toThrow(
      /作業領域の空き/,
    );
    await expect(
      runConvert(deps(), payload({ expectedSizeBytes: 0 }), job()),
    ).rejects.toBeInstanceOf(RetryLater);
  });

  it('元のPAT・PMTが壊れていて映像が見つからなければ、やり直さず失敗にする', async () => {
    source = buildTs({ videoPackets: 800, audioPackets: 200, withoutPsi: true });
    setRecord();
    fake({ FAKE_FFPROBE_SRC: JSON.stringify({ streams: [], format: { duration: '10' } }) });
    await expect(
      runConvert(deps(), payload({ expectedSizeBytes: source.length }), job()),
    ).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it('保存先がMIRUNE_ARCHIVE_ROOTの外なら、何も書かずに失敗にする', async () => {
    await expect(
      runConvert(
        deps(),
        payload({ targetStorage: { id: 2, path: join(root, 'elsewhere') } }),
        job(),
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(calls()).toEqual([]);
  });

  it('保存先の外へ出る相対パスは拒否する', async () => {
    await expect(
      runConvert(deps(), payload({ targetRelPath: '../../etc/x.ts' }), job()),
    ).rejects.toThrow(/置き場の外/);
  });

  it('切り出した大きさが記録と違えば失敗する（途中で切れた）', async () => {
    mock.streams.set(`${RECORDER}/${RECORD_ID}`, source.subarray(0, source.length - 188));
    await expect(runConvert(deps(), payload(), job())).rejects.toThrow(
      /切り出した大きさが合わない/,
    );
  });
});

describe('CMの位置を調べるために録画データを残す（cm-detection.md §4.22）', () => {
  const redisText = new Map<string, string>();
  const sources = (): CmSourceStore => ({
    workDir: config.workDir,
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
  });

  afterEach(() => {
    redisText.clear();
  });

  it('頼まれていれば、変換のあと写した録画データを置き場に移して残し、登録の結果で知らせる', async () => {
    const result = await runConvert(
      deps({ cmSources: sources() }),
      payload({ keepSourceForCm: { minFreePercent: 0 } }),
      job(),
    );
    expect(result.cmSource).toEqual({
      worker: 'server',
      recordingId: RECORDING_ID,
      recorder: RECORDER,
      recordId: RECORD_ID,
      sizeBytes: source.length,
    });
    const kept = join(cmSourceRoot(config.workDir), cmSourceKey(RECORDING_ID), 'src.ts');
    expect((await stat(kept)).size).toBe(source.length);
    // 変換の作業領域は消える
    expect(existsSync(join(config.workDir, '7'))).toBe(false);
    expect(JSON.parse(redisText.get(redisKeys.cmSource(RECORDING_ID)) ?? '{}')).toMatchObject({
      worker: 'server',
      startTimeMs: Date.UTC(2026, 10, 6, 16, 42, 47),
    });
    const added = registry.add.mock.calls.at(-1) as unknown as [string, { result: unknown }];
    expect(added[1].result).toMatchObject({ cmSource: { recordId: RECORD_ID } });
  });

  it('全録から外した局のリングからの変換も、全録の記録と同じ鍵（recorder・記録の番号）で残す（§4.24）', async () => {
    const dir = join(config.ringRoot, 'orphan');
    await mkdir(dir, { recursive: true });
    const tsFile = join(dir, 'x.ts');
    const dataFile = join(dir, 'x.json');
    await writeFile(tsFile, source);
    await writeFile(
      dataFile,
      JSON.stringify({ records: { [String(RECORD_ID)]: { start: { pos: 0 } } } }),
    );
    mock.recorders.clear();
    const result = await runConvert(
      deps({ cmSources: sources() }),
      payload({
        keepSourceForCm: { minFreePercent: 0 },
        source: {
          kind: 'ring',
          tsFile,
          dataFile,
          recordId: RECORD_ID,
          expectedSizeBytes: source.length,
        },
      }),
      job(),
    );
    expect(result.cmSource).toEqual({
      worker: 'server',
      recordingId: RECORDING_ID,
      recorder: RECORDER,
      recordId: RECORD_ID,
      sizeBytes: source.length,
    });
    const kept = join(cmSourceRoot(config.workDir), cmSourceKey(RECORDING_ID), 'src.ts');
    expect((await stat(kept)).size).toBe(source.length);
  });

  it('頼まれていない・このマシンで検出が動かない・上限なら残さない', async () => {
    const plain = await runConvert(deps({ cmSources: sources() }), payload(), job());
    expect(plain.cmSource).toBeUndefined();
    const noDetect = await runConvert(
      deps(),
      payload({ keepSourceForCm: { minFreePercent: 0 } }),
      job(),
    );
    expect(noDetect.cmSource).toBeUndefined();
    // 自動削除のしきい値を100 %にすると、空きの下限を割るので残さない
    const full = await runConvert(
      deps({ cmSources: sources() }),
      payload({ keepSourceForCm: { minFreePercent: 100 } }),
      job(),
    );
    expect(full.cmSource).toBeUndefined();
    expect(await listCmSources(sources())).toEqual([]);
    expect(existsSync(join(config.workDir, '7'))).toBe(false);
  });

  it('変換が失敗したら残さない', async () => {
    fake({ FAKE_TSREPLACE: 'fail' });
    await expect(
      runConvert(
        deps({ cmSources: sources() }),
        payload({ keepSourceForCm: { minFreePercent: 0 } }),
        job(),
      ),
    ).rejects.toThrow();
    expect(await listCmSources(sources())).toEqual([]);
    expect(redisText.size).toBe(0);
  });
});

describe('直接読み（docs/design/convert-direct.md）', () => {
  const DAY = 24 * 3_600_000;
  const directPayload = (over: Partial<ConvertPayload> = {}) =>
    payload({ overwriteAtMs: Date.now() + DAY, ...over });
  const tsreplaceCall = () => calls().find((c) => c.tool === 'tsreplace');
  /** 入力が作業領域のFIFO（標準入力の`-`ではない。tsreplace 0.22の`-i -`は映像のPIDが変わる） */
  const readsFifo = () => {
    const argv = tsreplaceCall()?.argv ?? [];
    return argv[0] === '-i' && (argv[1] ?? '').endsWith('.fifo');
  };

  beforeEach(() => {
    config.directRead = true;
  });

  it('元を作業領域へ写さずFIFOへ流し込み、流しながらの検査で変換が通る', async () => {
    const j = job();
    const result = await runConvert(deps(), directPayload(), j);
    expect(readsFifo()).toBe(true);
    // 元の検査は流しながら数えた結果（classicと同じ値）。再生時間は頭と末尾から求めた値で検証に通る
    expect(result).toMatchObject({ sourceTei: 2, sourceScrambled: 0, durationMs: 2_773_350 });
    expect(result.metrics).toMatchObject({
      mode: 'batch',
      directRead: true,
      inputBytes: source.length,
    });
    expect(result.metrics).not.toHaveProperty('directSkipped');
    // 写す段（extractingの100）はなく、変換から始まる。元のffprobeは頭と末尾だけ
    expect(stagesOf(j)).toEqual(['extracting', 'encoding', 'verifying']);
    const probed = calls()
      .filter((c) => c.tool === 'ffprobe')
      .map((c) => c.argv.at(-1)?.split('/').at(-1));
    expect(probed).toEqual(['head.ts', 'tail.ts', 'out.ts']);
    expect(existsSync(join(config.workDir, '7'))).toBe(false);
    expect(registry.add).toHaveBeenCalledTimes(1);
  });

  it('上書きの見込みが分からない・余裕が足りないときは、写してから変換する', async () => {
    for (const overwriteAtMs of [undefined, Date.now() + 10 * 60_000]) {
      calls().length = 0;
      await rm(logFile, { force: true });
      const result = await runConvert(
        deps(),
        payload(overwriteAtMs === undefined ? {} : { overwriteAtMs }),
        job(),
      );
      expect(readsFifo()).toBe(false);
      expect(result.metrics).toMatchObject({
        directRead: false,
        directSkipped: '上書きまでの余裕が足りない',
      });
    }
  });

  it('余裕の条件は、30分に番組の長さの2倍を足した残り', () => {
    const now = 1_000_000_000;
    const D = 3_600_000;
    expect(hasDirectMargin(now + 30 * 60_000 + 2 * D, D, now)).toBe(true);
    expect(hasDirectMargin(now + 30 * 60_000 + 2 * D - 1, D, now)).toBe(false);
    expect(hasDirectMargin(null, D, now)).toBe(false);
  });

  /** 元の側の失敗を書き込む口つきのジョブ */
  const jobWithDisable = (attemptsMade = 0) => {
    const disableDirect = vi.fn(() => Promise.resolve());
    return { ...job(attemptsMade), disableDirect };
  };

  it('変換の道具の失敗では直接読みをやめない（disableDirectを呼ばず、次の試行も直接読み）', async () => {
    fake({ FAKE_TSREPLACE: 'fail' });
    const failing = jobWithDisable();
    await expect(runConvert(deps(), directPayload(), failing)).rejects.toThrow(/tsreplace/);
    expect(failing.disableDirect).not.toHaveBeenCalled();
    fake({ FAKE_TSREPLACE: 'ok' });
    const retried = await runConvert(deps(), directPayload(), job(1));
    expect(retried.metrics).toMatchObject({ mode: 'batch', directRead: true, attempt: 2 });
    expect(readsFifo()).toBe(true);
  });

  it('GPUを見失った・workerの停止の次の試行も、直接読みのままやり直す', async () => {
    const lost = await runConvert(deps(), directPayload(), {
      ...job(1),
      previousError: 'GPUを見失った（CUDA_ERROR_NO_DEVICE）',
    });
    expect(lost.metrics).toMatchObject({ mode: 'batch', directRead: true });
  });

  it('元の側の失敗は、ジョブのデータに書く。directDisabledのある次の試行は写す形にし、理由をdirectSkippedに残す', async () => {
    mock.streams.set(`${RECORDER}/${RECORD_ID}`, source.subarray(0, source.length - 188));
    const failing = jobWithDisable();
    await expect(runConvert(deps(), directPayload(), failing)).rejects.toThrow(
      /流し込んだ大きさが合わない/,
    );
    expect(failing.disableDirect).toHaveBeenCalledTimes(1);
    mock.streams.set(`${RECORDER}/${RECORD_ID}`, source);
    await rm(logFile, { force: true });
    const result = await runConvert(
      deps(),
      directPayload({ directDisabled: '流し込んだ大きさが合わない（1 / 2）', directDisabledAt: 0 }),
      job(1),
    );
    expect(readsFifo()).toBe(false);
    expect(result.metrics).toMatchObject({ directRead: false, mode: 'batch' });
    expect(String(result.metrics.directSkipped)).toContain('元の側の問題');
    config.directRead = false;
    await rm(logFile, { force: true });
    await runConvert(deps(), directPayload(), job());
    expect(readsFifo()).toBe(false);
  });

  it('流れの頭が暗号のままなら、流し込まず、写す形に切り替えて（解き直せなければ）復号できない失敗にする', async () => {
    source = buildTs({
      videoPackets: 800,
      audioPackets: 200,
      dataPackets: 100,
      scrambledVideo: true,
    });
    setRecord();
    const error: unknown = await runConvert(deps(), directPayload(), job()).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(UnrecoverableError);
    expect(isUndecodedFailure((error as Error).message)).toBe(true);
    expect(calls().some((c) => c.tool === 'tsreplace')).toBe(false);
  });

  it('頭が解けていて途中から暗号のままなら、変換の結果を捨てて失敗にする（次の試行は写す形で、解き直せる）', async () => {
    const ts = buildTs({ videoPackets: 3200, audioPackets: 800, dataPackets: 100 });
    // 映像のPESの先頭を、後ろの7割だけ暗号のままの形にする
    const pusi: number[] = [];
    for (let at = 0; at + 188 <= ts.length; at += 188) {
      const pid = (((ts[at + 1] ?? 0) & 0x1f) << 8) | (ts[at + 2] ?? 0);
      if (pid === 0x111 && ((ts[at + 1] ?? 0) & 0x40) !== 0) pusi.push(at);
    }
    for (const at of pusi.slice(Math.floor(pusi.length * 0.3))) {
      ts[at + 4] = 0x9a;
      ts[at + 5] = 0x3c;
      ts[at + 6] = 0x77;
    }
    source = ts;
    setRecord();
    config.directHeadBytes = 188 * 400;
    const error: unknown = await runConvert(deps(), directPayload(), job()).catch(
      (e: unknown) => e,
    );
    expect(error).not.toBeInstanceOf(UnrecoverableError);
    expect((error as Error).message).toMatch(/暗号のままの部分があった/);
    expect(readsFifo()).toBe(true);
    expect(registry.add).not.toHaveBeenCalled();
    expect(existsSync(join(config.workDir, '7'))).toBe(false);
    // 次の試行は写す形。解き直せるなら解き直して変換する
    const decoded = buildTs({ videoPackets: 3200, audioPackets: 800, dataPackets: 100 });
    const redecode = vi.fn(async (request: { dest: string }) => {
      await writeFile(request.dest, decoded);
      return true;
    });
    source = ts;
    setRecord({ size: decoded.length });
    const second = await runConvert(
      deps({ redecode }),
      directPayload({ directDisabled: (error as Error).message }),
      job(1),
    );
    expect(redecode).toHaveBeenCalledTimes(1);
    expect(second.metrics).toMatchObject({ directRead: false });
  });

  it('元が途中で切れて大きさが合わなければ、変換の結果を捨てて失敗にする', async () => {
    mock.streams.set(`${RECORDER}/${RECORD_ID}`, source.subarray(0, source.length - 188));
    const error: unknown = await runConvert(deps(), directPayload(), job()).catch(
      (e: unknown) => e,
    );
    expect((error as Error).message).toMatch(/流し込んだ大きさが合わない/);
    expect(registry.add).not.toHaveBeenCalled();
  });

  it('tsreplaceが失敗したら例外にする。作業領域は片づく', async () => {
    fake({ FAKE_TSREPLACE: 'fail' });
    await expect(runConvert(deps(), directPayload(), job())).rejects.toThrow(/tsreplace/);
    expect(existsSync(join(config.workDir, '7'))).toBe(false);
  });

  it('出来上がりの映像のPIDが元と違えば（tsreplaceの版の不具合）、置かずに失敗にする。FIFOも残さない', async () => {
    fake({
      FAKE_FFPROBE_OUT: probeJson().replace('"id":"0x111"', '"id":"0x0"'),
    });
    await expect(runConvert(deps(), directPayload(), job())).rejects.toThrow(/映像のPIDが元と違う/);
    expect(registry.add).not.toHaveBeenCalled();
    expect(existsSync(join(config.workDir, '7'))).toBe(false);
  });

  it('頭を読むffprobeが映像を見つけられなければ、写す形に切り替えて変換する', async () => {
    fake({ FAKE_FFPROBE_HEAD: JSON.stringify({ streams: [], format: {} }) });
    const result = await runConvert(deps(), directPayload(), job());
    expect(result.metrics).toMatchObject({
      directRead: false,
      directSkipped: '流れの頭に映像が見つからない',
    });
  });

  describe('コピーしながら変換（CMの位置を調べる録画データを、流しながらsrc.tsへ書く）', () => {
    const redisText = new Map<string, string>();
    const sources = (): CmSourceStore => ({
      workDir: config.workDir,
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
    });
    afterEach(() => {
      redisText.clear();
    });

    it('頼まれていて残せる見込みなら、流しながら同じバイトを書き、変換のあとそのまま残す', async () => {
      const result = await runConvert(
        deps({ cmSources: sources() }),
        directPayload({ keepSourceForCm: { minFreePercent: 0 } }),
        job(),
      );
      expect(readsFifo()).toBe(true);
      expect(result.metrics).toMatchObject({ directRead: true, directCopy: true });
      expect(result.cmSource).toMatchObject({ recordId: RECORD_ID, sizeBytes: source.length });
      const kept = join(cmSourceRoot(config.workDir), cmSourceKey(RECORDING_ID), 'src.ts');
      expect(readFileSync(kept).equals(source)).toBe(true);
      expect(existsSync(join(config.workDir, '7'))).toBe(false);
    });

    it('頼まれていない、または残せない見込み（空き）なら、書かない', async () => {
      const plain = await runConvert(deps({ cmSources: sources() }), directPayload(), job());
      expect(plain.metrics).toMatchObject({ directRead: true, directCopy: false });
      expect(plain.cmSource).toBeUndefined();
      const full = await runConvert(
        deps({ cmSources: sources() }),
        directPayload({ keepSourceForCm: { minFreePercent: 100 } }),
        job(),
      );
      expect(full.metrics).toMatchObject({ directRead: true, directCopy: false });
      expect(full.cmSource).toBeUndefined();
    });
  });

  it('元の一部が欠けて流れの終わりが早まったら（再生時間が1秒を超えてずれる）、置かずに失敗にする', async () => {
    // 末尾の控えの終了時刻が元より2秒早い（欠けた）形。流した大きさが合っていても、再生時間の照合で落ちる
    fake({ FAKE_FFPROBE_TAIL: probeJson({ duration: 0.75, start: 2772 }) });
    await expect(runConvert(deps(), directPayload(), job())).rejects.toThrow(/再生時間が元と/);
    expect(registry.add).not.toHaveBeenCalled();
  });

  describe('障害の場面', () => {
    /** 本物のクライアントのgetRecordを、呼ぶたびに差し替えられるようにする */
    const clientWith = (over: {
      getRecord?: (n: number) => unknown;
      streamUrl?: URL;
    }): NonNullable<ConvertDeps['createClient']> => {
      let n = 0;
      return (baseUrl: string) => {
        const real = timeshiftClient(baseUrl);
        return {
          ...real,
          getRecord: async (recorder: string, recordId: number) => {
            n += 1;
            const custom = over.getRecord?.(n);
            if (custom instanceof Error) throw custom;
            return (await custom) ?? (await real.getRecord(recorder, recordId));
          },
          recordStreamUrl: (recorder: string, recordId: number) =>
            over.streamUrl ?? real.recordStreamUrl(recorder, recordId),
        } as unknown as ReturnType<NonNullable<ConvertDeps['createClient']>>;
      };
    };

    it('mirakcの置き場が分からない間は、試行を使わずあとでやり直す（RetryLater）', async () => {
      const createClient = clientWith({
        getRecord: () => new TimeshiftLocationError('ch_1'),
      });
      await expect(
        runConvert(deps({ createClient }), directPayload(), job()),
      ).rejects.toBeInstanceOf(RetryLater);
    });

    it('直接読みを始める前にmirakcへつながらなければ、試行を使わずあとでやり直す', async () => {
      const createClient = clientWith({ streamUrl: new URL('http://127.0.0.1:1/x') });
      await expect(
        runConvert(deps({ createClient }), directPayload(), job()),
      ).rejects.toBeInstanceOf(RetryLater);
    });

    it('読んでいるあいだに記録が上書きされたら（開始時刻・大きさが変わる）、直接読みの結果を捨てて写す形にする', async () => {
      const createClient = clientWith({
        getRecord: async (n) => {
          if (n < 2) return undefined;
          const real = timeshiftClient(mirakcUrl);
          const record = await real.getRecord(RECORDER, RECORD_ID);
          return { ...record, startTime: record.startTime + 30_000 };
        },
      });
      const error: unknown = await runConvert(deps({ createClient }), directPayload(), job()).catch(
        (e: unknown) => e,
      );
      expect((error as Error).message).toMatch(/上書きで変わった/);
      expect(registry.add).not.toHaveBeenCalled();
    });

    it('写す形でも、写し終えたあとに記録が上書きで変わっていたら失敗にする', async () => {
      config.directRead = false;
      const createClient = clientWith({
        getRecord: async (n) => {
          if (n < 2) return undefined;
          const real = timeshiftClient(mirakcUrl);
          const record = await real.getRecord(RECORDER, RECORD_ID);
          return { ...record, size: record.size - 188 * 10 };
        },
      });
      await expect(runConvert(deps({ createClient }), payload(), job())).rejects.toThrow(
        /上書きで変わった/,
      );
      expect(registry.add).not.toHaveBeenCalled();
    });

    it('記録が積んだときより小さい（頭が切り詰められた）ときは、直接読みにしない', async () => {
      const result = await runConvert(
        deps(),
        directPayload({ expectedSizeBytes: source.length + 188 * 100 }),
        job(),
      );
      expect(result.metrics).toMatchObject({
        directRead: false,
        directSkipped: '記録の頭が上書きで切り詰められている',
      });
    });
  });

  describe('やり直しの形の判定の表（docs/design/convert-direct.md §5）', () => {
    /** 頭（先頭の約15%）は解けていて、残りが暗号のままの元 */
    const damagedAfterHead = () => {
      const ts = buildTs({ videoPackets: 3200, audioPackets: 800, dataPackets: 100 });
      const pusi: number[] = [];
      for (let at = 0; at + 188 <= ts.length; at += 188) {
        const pid = (((ts[at + 1] ?? 0) & 0x1f) << 8) | (ts[at + 2] ?? 0);
        if (pid === 0x111 && ((ts[at + 1] ?? 0) & 0x40) !== 0) pusi.push(at);
      }
      for (const at of pusi.slice(Math.floor(pusi.length * 0.3))) {
        ts[at + 4] = 0x9a;
        ts[at + 5] = 0x3c;
        ts[at + 6] = 0x77;
      }
      return ts;
    };

    it('道具の失敗1回（元は無事）→ 次は直接読み（一括）', async () => {
      fake({ FAKE_TSREPLACE: 'fail-late' });
      const failing = jobWithDisable();
      await expect(runConvert(deps(), directPayload(), failing)).rejects.toThrow(/tsreplace/);
      expect(failing.disableDirect).not.toHaveBeenCalled();
      fake({ FAKE_TSREPLACE: 'ok' });
      const next = await runConvert(deps(), directPayload(), job(1));
      expect(next.metrics).toMatchObject({ directRead: true, mode: 'batch' });
    });

    it('道具の失敗が2回続いたあとの試行 → 写す形の2段階（最後の救済）', async () => {
      const last = await runConvert(deps(), directPayload(), job(2));
      expect(readsFifo()).toBe(false);
      expect(last.metrics).toMatchObject({ directRead: false, mode: 'two-stage' });
      expect(String(last.metrics.directSkipped)).toContain('道具の失敗が続いた');
    });

    it('道具の失敗 + 元が暗号のまま → 元の側の失敗として、次は写す形（理由をdirectDisabledへ）', async () => {
      source = damagedAfterHead();
      setRecord();
      config.directHeadBytes = 188 * 400;
      fake({ FAKE_TSREPLACE: 'fail-late' });
      const failing = jobWithDisable();
      const error: unknown = await runConvert(deps(), directPayload(), failing).catch(
        (e: unknown) => e,
      );
      expect((error as Error).message).toMatch(/暗号のまま/);
      expect(failing.disableDirect).toHaveBeenCalledTimes(1);
    });

    it('元の側の問題で写す形に切り替えたあと、さらに道具で落ちたら、次は写す形の2段階', async () => {
      const afterSwitch = (attemptsMade: number) =>
        runConvert(
          deps(),
          directPayload({ directDisabled: '大きさが合わない', directDisabledAt: 0 }),
          job(attemptsMade),
        );
      expect((await afterSwitch(1)).metrics).toMatchObject({ directRead: false, mode: 'batch' });
      expect((await afterSwitch(2)).metrics).toMatchObject({
        directRead: false,
        mode: 'two-stage',
      });
    });
  });

  it('余裕は試行ごとに見直す（時刻が進んで足りなくなったら、同じ番組でも写す形にする）', async () => {
    const overwriteAtMs = 1_000_000_000_000 + 24 * 3_600_000;
    const early = await runConvert(
      { ...deps(), now: () => 1_000_000_000_000 },
      directPayload({ overwriteAtMs }),
      job(),
    );
    expect(early.metrics).toMatchObject({ directRead: true });
    const late = await runConvert(
      { ...deps(), now: () => overwriteAtMs - 10 * 60_000 },
      directPayload({ overwriteAtMs }),
      job(),
    );
    expect(late.metrics).toMatchObject({ directRead: false });
  });

  it('上書きの見込みは今のリングから見直す（いちばん古い記録との差から、保持の幅が短ければ写す形）', async () => {
    const recorder = mock.recorders.get(RECORDER);
    const first = recorder?.records[0];
    if (recorder === undefined || first === undefined) throw new Error('記録がない');
    // 保持の幅が10分しかない（いちばん古い記録が、この記録の10分前）：今の記録の頭は、あと10分で上書きされる
    recorder.records.unshift({
      ...first,
      id: first.id - 1,
      startTime: first.startTime - 10 * 60_000,
    });
    const short = await runConvert(deps(), directPayload(), job());
    expect(short.metrics).toMatchObject({
      directRead: false,
      directSkipped: '上書きまでの余裕が足りない',
    });
    // 保持の幅が十分（2日）なら直接読み
    recorder.records[0] = {
      ...first,
      id: first.id - 1,
      startTime: first.startTime - 2 * 86_400_000,
    };
    const long = await runConvert(deps(), directPayload(), job());
    expect(long.metrics).toMatchObject({ directRead: true });
  });

  it('ソフトウェアのエンコーダーのときは直接読みにしない', async () => {
    const result = await runConvert(
      deps({ encoder: createSoftwareEncoder(fakeBin('ffmpeg')) }),
      directPayload(),
      job(),
    );
    expect(result.metrics).toMatchObject({ directRead: false });
    expect(String(result.metrics.directSkipped)).toContain('ソフトウェア');
  });

  it('FIFOを作れなければ（一時の置き場が使えない）、その試行は写す形にし、理由を残す', async () => {
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = join(root, 'no-such-dir');
    try {
      const result = await runConvert(deps(), directPayload(), job());
      expect(result.metrics).toMatchObject({ directRead: false, directSkipped: 'FIFOを作れない' });
    } finally {
      if (saved === undefined) Reflect.deleteProperty(process.env, 'TMPDIR');
      else process.env.TMPDIR = saved;
    }
  });

  it('tsreplaceがFIFOを開かないまま取り消されても、書き手が詰まらず、FIFOも残らない', async () => {
    fake({ FAKE_TSREPLACE: 'hang' });
    const controller = new AbortController();
    const running = runConvert({ ...deps(), signal: controller.signal }, directPayload(), job());
    const settled = running.then(
      () => 'resolved',
      () => 'rejected',
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    controller.abort();
    expect(await settled).toBe('rejected');
    expect(existsSync(join(config.workDir, '7'))).toBe(false);
    const { readdirSync } = await import('node:fs');
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith('mirune-7-'))).toEqual([]);
  });

  it('変換の進み具合は、流したバイト数から割合を出す（stderrの行は使わない）', async () => {
    let clock = 1_000_000;
    const j = job();
    fake({ FAKE_BATCH_PROGRESS_LINE: '10000 frames: 600.00 fps' });
    await runConvert({ ...deps(), now: () => (clock += 6_000) }, directPayload(), j);
    const encoding = recordedPercents(j);
    expect(encoding.length).toBeGreaterThan(0);
    expect(encoding[0]?.percent).toBe(99);
  });
});

describe('errorsInProgram（番組の放送時間の中の乱れだけを数える）', () => {
  /** 休止明けの番組の記録：先頭の30分が休止中のデータで乱れが多く、番組の中（30〜31分）に2件だけ */
  const inspection = (timeline: [number, number, number][] | null): TsInspection =>
    ({
      tei: timeline?.reduce((sum, [, tei]) => sum + tei, 0) ?? 76295,
      ccErrors: timeline?.reduce((sum, [, , cc]) => sum + cc, 0) ?? 5,
      errorTimeline:
        timeline === null
          ? null
          : new Map(timeline.map(([second, tei, ccErrors]) => [second, { tei, ccErrors }])),
    }) as TsInspection;

  const hiatusThenProgram = inspection([
    [10, 40_000, 0],
    [1700, 36_000, 5],
    [1810, 2, 0],
  ]);

  it('窓がなければ記録全体', () => {
    expect(errorsInProgram(hiatusThenProgram, undefined)).toEqual({
      tei: 76_002,
      ccErrors: 5,
      excluded: false,
    });
  });

  it('放送時間の外（休止中）の乱れを除く', () => {
    const window = { fromMs: 1800 * 1000, toMs: 1860 * 1000 };
    expect(errorsInProgram(hiatusThenProgram, window)).toEqual({
      tei: 2,
      ccErrors: 0,
      excluded: true,
    });
  });

  it('窓が記録の先頭より前から始まる（番組の途中から始まった記録）なら、先頭から数える', () => {
    const window = { fromMs: -600 * 1000, toMs: 1800 * 1000 };
    expect(errorsInProgram(hiatusThenProgram, window)).toEqual({
      tei: 76_000,
      ccErrors: 5,
      excluded: true,
    });
  });

  it('窓の中にすべての乱れがあれば、除いていない', () => {
    const window = { fromMs: -1000, toMs: 3_600_000 };
    expect(errorsInProgram(hiatusThenProgram, window).excluded).toBe(false);
  });

  it('乱れの時刻が分からなければ（PCRが読めない）記録全体', () => {
    expect(errorsInProgram(inspection(null), { fromMs: 0, toMs: 1000 })).toEqual({
      tei: 76_295,
      ccErrors: 5,
      excluded: false,
    });
  });
});

describe('全録から外した局のリングからの変換（docs/design/retention.md §7.6）', () => {
  const RING_RECORD_ID = 1793983367;
  /** ring/orphan/ に、記録をリングの途中から始めて折り返す形で置く */
  async function placeRing(options: { startPos?: number; records?: number[] } = {}) {
    const dir = join(config.ringRoot, 'orphan');
    await mkdir(dir, { recursive: true });
    const size = source.length;
    const startPos = options.startPos ?? 188 * 37;
    const ring = Buffer.alloc(size, 0xff);
    for (let i = 0; i < size; i += 1) ring[(startPos + i) % size] = source[i] ?? 0;
    const tsFile = join(dir, 'ch_3273801040.ts-file.1793000000');
    const dataFile = join(dir, 'ch_3273801040.data-file.1793000000');
    await writeFile(tsFile, ring);
    const records: Record<string, { start: { pos: number } }> = {};
    for (const id of options.records ?? [RING_RECORD_ID])
      records[String(id)] = { start: { pos: startPos } };
    await writeFile(dataFile, JSON.stringify({ records }));
    return { tsFile, dataFile };
  }
  const ringPayload = (
    files: { tsFile: string; dataFile: string },
    over: Partial<ConvertPayload> = {},
  ) =>
    payload({
      source: {
        kind: 'ring',
        tsFile: files.tsFile,
        dataFile: files.dataFile,
        recordId: RING_RECORD_ID,
        expectedSizeBytes: source.length,
      },
      ...over,
    });

  it('mirakcのrecords APIを使わず、リングを直接読んで変換し、登録まで通る（折り返しをまたぐ記録も）', async () => {
    const files = await placeRing();
    mock.recorders.clear(); // mirakcは記録を知らない
    const j = job();
    const result = await runConvert(deps(), ringPayload(files), j);
    expect(result.sizeBytes).toBeGreaterThan(0);
    expect(registry.add).toHaveBeenCalledTimes(1);
    expect([...new Set(stagesOf(j))]).toEqual(['extracting', 'encoding', 'verifying']);
    // 読み取りは元のファイルを変えない（リングは読み取りだけ）
    expect((await stat(files.tsFile)).size).toBe(source.length);
    expect(existsSync(join(config.workDir, '7'))).toBe(false);
  });

  it('リングのファイルが全録の置き場の外なら、読まずに失敗にする（再試行しない）', async () => {
    const outside = join(root, 'elsewhere');
    await mkdir(outside, { recursive: true });
    await mkdir(config.ringRoot, { recursive: true });
    const tsFile = join(outside, 'x.ts-file');
    const dataFile = join(outside, 'x.data-file');
    await writeFile(tsFile, source);
    await writeFile(
      dataFile,
      JSON.stringify({ records: { [String(RING_RECORD_ID)]: { start: { pos: 0 } } } }),
    );
    const error: unknown = await runConvert(deps(), ringPayload({ tsFile, dataFile }), job()).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(UnrecoverableError);
    expect(registry.add).not.toHaveBeenCalled();
  });

  it('リングのファイルがない・記録がdata-fileにないときは、再試行しない失敗にする', async () => {
    const files = await placeRing({ records: [1] });
    const missingRecord: unknown = await runConvert(deps(), ringPayload(files), job()).catch(
      (e: unknown) => e,
    );
    expect(missingRecord).toBeInstanceOf(UnrecoverableError);
    await rm(files.tsFile);
    const missingFile: unknown = await runConvert(deps(), ringPayload(files), job()).catch(
      (e: unknown) => e,
    );
    expect(missingFile).toBeInstanceOf(UnrecoverableError);
    expect(registry.add).not.toHaveBeenCalled();
  });

  it('全録の録画先の目印がなければ、読まずにあとでやり直す（ファイルが見えないのを消えたと見なさない）', async () => {
    const files = await placeRing();
    const guard = createStorageMarkerGuard({
      kinds: ['ring'],
      roots: { ring: config.ringRoot, archive: config.archiveRoot, backup: join(root, 'backup') },
      cacheMs: 0,
    });
    const error: unknown = await runConvert(
      deps({ storageGuard: guard }),
      ringPayload(files),
      job(),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RetryLater);
    expect(registry.add).not.toHaveBeenCalled();
  });
});

describe('置き場所の目印', () => {
  const guard = () =>
    createStorageMarkerGuard({
      kinds: ['archive'],
      roots: {
        ring: join(root, 'ring'),
        archive: config.archiveRoot,
        backup: join(root, 'backup'),
      },
      cacheMs: 0,
    });

  it('変換済みの保存先の目印がなければ、始めずにあとでやり直す。外部の道具も動かさず、何も書かない', async () => {
    const error = await runConvert(deps({ storageGuard: guard() }), payload(), job()).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(RetryLater);
    expect((error as RetryLater).delayMs).toBeGreaterThan(0);
    expect(calls()).toEqual([]);
    expect(registry.add).not.toHaveBeenCalled();
    expect(existsSync(join(config.workDir, '7'))).toBe(false);
  });

  it('全録が元の変換は、全録の録画先の目印がなければ、mirakcにつながずにあとでやり直す', async () => {
    await writeFile(join(config.archiveRoot, '.mirune-storage'), 'mirune_storage=1\n');
    const ringGuard = createStorageMarkerGuard({
      kinds: ['ring', 'archive'],
      roots: {
        ring: join(root, 'ring'),
        archive: config.archiveRoot,
        backup: join(root, 'backup'),
      },
      cacheMs: 0,
    });
    const getRecord = vi.fn();
    const error = await runConvert(
      deps({ storageGuard: ringGuard, createClient: () => ({ getRecord }) as never }),
      payload(),
      job(),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RetryLater);
    expect(getRecord).not.toHaveBeenCalled();
    expect(calls()).toEqual([]);
  });

  it('足した保存先（目印の一覧にある）の目印がなければ、始めずにあとでやり直す', async () => {
    await writeFile(join(config.archiveRoot, '.mirune-storage'), 'mirune_storage=1\n');
    const listFile = join(root, 'sub-storage-markers');
    await writeFile(listFile, `${payload().targetStorage.path}\n`);
    const subGuard = createStorageMarkerGuard({
      kinds: ['archive'],
      roots: {
        ring: join(root, 'ring'),
        archive: config.archiveRoot,
        backup: join(root, 'backup'),
      },
      cacheMs: 0,
      subStorageListFile: listFile,
    });
    const error = await runConvert(deps({ storageGuard: subGuard }), payload(), job()).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(RetryLater);
    expect((error as RetryLater).message).toContain('足した保存先');
    expect(calls()).toEqual([]);
    // 保存先の目印が置かれれば、変換する
    await mkdir(payload().targetStorage.path, { recursive: true });
    await writeFile(join(payload().targetStorage.path, '.mirune-storage'), 'mirune_storage=1\n');
    const result = await runConvert(deps({ storageGuard: subGuard }), payload(), job());
    expect(result.path).toContain(config.archiveRoot);
  });

  it('目印があれば、そのまま変換する', async () => {
    await writeFile(join(config.archiveRoot, '.mirune-storage'), 'mirune_storage=1\n');
    const result = await runConvert(deps({ storageGuard: guard() }), payload(), job());
    expect(result.path).toContain(config.archiveRoot);
  });
});

describe('映像の解像度が途中で変わる録画（docs/design/convert-direct.md §7）', () => {
  const tsreplaces = () => calls().filter((c) => c.tool === 'tsreplace');
  // 区間の長さの偽のffprobeの値は、試験のあとに消す（次の試験に残さない）
  afterEach(() => {
    for (let i = 0; i < 4; i += 1) Reflect.deleteProperty(process.env, `FAKE_FFPROBE_SEG-${i}-OUT`);
  });
  const argvText = (c: { argv: string[] }) => c.argv.join(' ');
  /** 映像のn番目のパケットのバイト位置 */
  const videoOffset = (data: Buffer, n: number): number => {
    let seen = 0;
    for (let off = 0; off + 188 <= data.length; off += 188) {
      if ((((data[off + 1] ?? 0) & 0x1f) << 8) + (data[off + 2] ?? 0) !== 0x111) continue;
      if (seen === n) return off;
      seen += 1;
    }
    throw new Error('映像のパケットが足りない');
  };
  const build = (sequences: NonNullable<Parameters<typeof buildTs>[0]['sequences']>) => {
    source = buildTs({
      videoPackets: 800,
      audioPackets: 200,
      dataPackets: 100,
      psiEvery: 60,
      sequences,
    });
    setRecord();
  };
  const hdSdHd = [
    { at: 0, width: 1440, height: 1080, picture: 1 as const },
    { at: 240, width: 720, height: 480, picture: 1 as const },
    { at: 480, width: 1440, height: 1080, picture: 1 as const },
  ];

  it('切り替えの位置で分け、部分ごとに元の解像度のまま（出力の大きさを指定せず）変換し、つなげる', async () => {
    build(hdSdHd);
    const result = await runConvert(deps(), payload(), job());
    const runs = tsreplaces();
    expect(runs).toHaveLength(3);
    for (const [i, run] of runs.entries()) {
      expect(run.argv[1]).toMatch(new RegExp(`seg-${i}\\.ts$`));
      expect(argvText(run)).not.toContain('--output-res');
      expect(argvText(run)).not.toContain('--dar');
    }
    // 出来上がりは部分をそのままつないだもの（元と同じ大きさ。偽のtsreplaceは中身を変えない）
    expect(result.sizeBytes).toBe(source.length);
    expect(result.metrics).toMatchObject({
      mode: 'batch',
      resolutionSplit: {
        parts: 3,
        dropped: 0,
        formats: ['1440x1080(16:9)', '720x480(16:9)', '1440x1080(16:9)'],
      },
    });
    expect(existsSync(join(config.workDir, '7'))).toBe(false);
    expect(registry.add).toHaveBeenCalledTimes(1);
  });

  it('解像度が同じで縦横比だけ変わる録画も分ける。引き伸ばしや帯は足さない', async () => {
    build([
      { at: 0, width: 720, height: 480, aspect: 3, picture: 1 },
      { at: 240, width: 720, height: 480, aspect: 2, picture: 1 },
    ]);
    const result = await runConvert(deps(), payload(), job());
    const runs = tsreplaces().map(argvText);
    expect(runs).toHaveLength(2);
    for (const run of runs) {
      expect(run).not.toContain('--output-res');
      expect(run).not.toContain('--vpp-pad');
    }
    expect(result.metrics).toMatchObject({
      resolutionSplit: { formats: ['720x480(16:9)', '720x480(4:3)'] },
    });
  });

  it('PMTが映像のPIDを差し替える録画（マルチ編成）は、PMTの位置で分け、区間ごとのPIDでキーフレームを確かめる', async () => {
    source = buildTs({
      videoPackets: 800,
      audioPackets: 200,
      dataPackets: 100,
      psiEvery: 60,
      pidSwitch: { atMedia: 360, videoPid: 0x211, audioPid: 0x212 },
      sequences: [
        { at: 0, width: 1440, height: 1080, picture: 1 },
        { at: 248, width: 720, height: 480, picture: 1 },
      ],
    });
    setRecord();
    // 区間の長さ（偽のffprobeが、部分の出力ごとに返す）
    fake({
      'FAKE_FFPROBE_SEG-0-OUT': JSON.stringify({ streams: [], format: { duration: '60.5' } }),
      'FAKE_FFPROBE_SEG-1-OUT': JSON.stringify({ streams: [], format: { duration: '30.25' } }),
    });
    const result = await runConvert(deps(), payload(), job());
    expect(tsreplaces()).toHaveLength(2);
    // 前の区間のPID（映像・音声）を閉じるパケットが、前の区間の終わりに2つ足される
    expect(result.sizeBytes).toBe(source.length + 2 * 188);
    expect(result.metrics).toMatchObject({
      resolutionSplit: { parts: 2, dropped: 0, formats: ['1440x1080(16:9)', '720x480(16:9)'] },
    });
    const out = readFileSync(result.path);
    const sections = JSON.parse(readFileSync(sectionsMetaPath(result.path), 'utf8')) as {
      sections: { startByte: number; endByte: number; startSec: number; durationSec: number }[];
    };
    const [first, second] = sections.sections;
    // 区間のバイト範囲は、つないだファイルの中で隙間なく並び、前の区間は閉じるパケットまでを含む
    expect(first).toMatchObject({ startByte: 0, startSec: 0, durationSec: 60.5, width: 1440 });
    expect(second).toMatchObject({
      endByte: result.sizeBytes,
      startSec: 60.5,
      durationSec: 30.25,
      width: 720,
    });
    expect(second?.startByte).toBe(first?.endByte);
    const closing = out.subarray((first?.endByte ?? 0) - 2 * 188, first?.endByte);
    expect([...closing.subarray(0, 6)]).toEqual([0x47, 0x41, 0x11, 0x30, 0x01, 0x80]);
    expect([...closing.subarray(188, 188 + 6)]).toEqual([0x47, 0x41, 0x12, 0x30, 0x01, 0x80]);
  });

  it('区間の長さを読めなければ、区間の一覧は残さない（再生は区間に分けずに作る）', async () => {
    source = buildTs({
      videoPackets: 800,
      audioPackets: 200,
      dataPackets: 100,
      psiEvery: 60,
      pidSwitch: { atMedia: 360, videoPid: 0x211, audioPid: 0x212 },
      sequences: [
        { at: 0, width: 1440, height: 1080, picture: 1 },
        { at: 248, width: 720, height: 480, picture: 1 },
      ],
    });
    setRecord();
    const result = await runConvert(deps(), payload(), job());
    expect(existsSync(sectionsMetaPath(result.path))).toBe(false);
  });

  it('同じPIDの中の解像度の変化には、閉じるパケットも区間の一覧のバイト範囲の食い違いも出さない', async () => {
    build([
      { at: 0, width: 1440, height: 1080, picture: 1 },
      { at: 240, width: 720, height: 480, picture: 1 },
    ]);
    fake({
      'FAKE_FFPROBE_SEG-0-OUT': JSON.stringify({ streams: [], format: { duration: '10' } }),
      'FAKE_FFPROBE_SEG-1-OUT': JSON.stringify({ streams: [], format: { duration: '5' } }),
    });
    const result = await runConvert(deps(), payload(), job());
    expect(result.sizeBytes).toBe(source.length);
    expect(existsSync(sectionsMetaPath(result.path))).toBe(true);
  });

  it('解像度が変わらない録画は、分けずに1回で変換する', async () => {
    build([{ at: 0, width: 1440, height: 1080, picture: 1 }]);
    const result = await runConvert(deps(), payload(), job());
    expect(tsreplaces()).toHaveLength(1);
    expect(result.metrics).not.toHaveProperty('resolutionSplit');
  });

  it('キーフレームのない部分は変換に渡さない（tsreplaceが異常終了する）', async () => {
    build([
      { at: 0, width: 1440, height: 1080, picture: 2 },
      { at: 240, width: 720, height: 480, picture: 1 },
    ]);
    const result = await runConvert(deps(), payload(), job());
    expect(tsreplaces()).toHaveLength(1);
    expect(result.sizeBytes).toBe(source.length - videoOffset(source, 240));
    expect(result.metrics).toMatchObject({ resolutionSplit: { parts: 1, dropped: 1 } });
  });

  it('どの部分にもキーフレームがなければ失敗にする', async () => {
    build([
      { at: 0, width: 1440, height: 1080, picture: 2 },
      { at: 240, width: 720, height: 480 },
    ]);
    await expect(runConvert(deps(), payload(), job())).rejects.toThrow(/キーフレーム/);
    expect(existsSync(join(config.workDir, '7'))).toBe(false);
  });

  it('2段階（再試行）でも、部分ごとにエンコーダーと置き換えを行う', async () => {
    build(hdSdHd);
    const result = await runConvert(deps(), payload(), job(1));
    expect(tsreplaces()).toHaveLength(3);
    for (const run of tsreplaces()) expect(run.argv).toContain('-r');
    const encodes = calls().filter((c) => c.tool === 'nvencc');
    expect(encodes).toHaveLength(3);
    expect(result.metrics).toMatchObject({ mode: 'two-stage' });
  });

  it('部分の変換が失敗したら、作業領域を片づけて失敗にする', async () => {
    build(hdSdHd);
    fake({ FAKE_TSREPLACE: 'fail' });
    await expect(runConvert(deps(), payload(), job())).rejects.toThrow(/tsreplace/);
    expect(tsreplaces()).toHaveLength(1);
    expect(existsSync(join(config.workDir, '7'))).toBe(false);
    expect(registry.add).not.toHaveBeenCalled();
  });

  it('進み具合は部分をまたいで進み、99 %を超えない', async () => {
    build(hdSdHd);
    fake({ FAKE_BATCH_PROGRESS_LINE: '1000 frames: 600.00 fps, 2451 kb/s' });
    const j = job();
    let clock = 1_000_000;
    await runConvert({ ...deps(), now: () => (clock += 10_000) }, payload(), j);
    const percents = recordedPercents(j).map((p) => p.percent ?? 0);
    expect(percents).toHaveLength(3);
    expect(percents[0]).toBeLessThan(percents[1] ?? 0);
    expect(percents[1]).toBeLessThan(percents[2] ?? 0);
    expect(Math.max(...percents)).toBeLessThanOrEqual(99);
  });

  describe('直接読み', () => {
    const DAY = 24 * 3_600_000;
    const readsFifo = () => (tsreplaces()[0]?.argv[1] ?? '').endsWith('.fifo');

    beforeEach(() => {
      config.directRead = true;
    });

    it('頭に切り替えの位置があれば、直接読みにせず、同じ試行で写して分けて変換する', async () => {
      build(hdSdHd);
      const result = await runConvert(deps(), payload({ overwriteAtMs: Date.now() + DAY }), job());
      expect(readsFifo()).toBe(false);
      expect(tsreplaces()).toHaveLength(3);
      expect(result.metrics).toMatchObject({
        directRead: false,
        resolutionSplit: { parts: 3 },
      });
      expect(String(result.metrics.directSkipped)).toContain('解像度が変わる');
    });

    it('流しているあいだに切り替えの位置が見つかったら、元の側の問題として止め、次は写して分ける', async () => {
      build([...hdSdHd.slice(0, 1), { at: 600, width: 720, height: 480, picture: 1 }]);
      config.directHeadBytes = 188 * 100;
      const disableDirect = vi.fn(() => Promise.resolve());
      await expect(
        runConvert(deps(), payload({ overwriteAtMs: Date.now() + DAY }), {
          ...job(),
          disableDirect,
        }),
      ).rejects.toThrow(/解像度が途中で変わる/);
      expect(disableDirect).toHaveBeenCalledTimes(1);
      await rm(logFile, { force: true });
      const retried = await runConvert(
        deps(),
        payload({
          overwriteAtMs: Date.now() + DAY,
          directDisabled: '映像の解像度が途中で変わる録画',
          directDisabledAt: 0,
        }),
        job(1),
      );
      expect(readsFifo()).toBe(false);
      expect(retried.metrics).toMatchObject({ directRead: false, resolutionSplit: { parts: 2 } });
    });
  });
});
