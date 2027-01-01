import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createMirakcClient } from '@mirune/shared/mirakc';
import type { StartSessionRequest } from '@mirune/shared/playback';
import { MockMirakc } from '../../testing/mock-mirakc';
import { readProgramMap } from '../../adapters/playback/pmt';
import { resolveTool } from '../../adapters/toolchain';
import { SessionManager, StreamerFailure } from './sessions';
import { createSessionStarter, isHeavyRequest } from './starter';

/*
 * 本物のffmpegで、再生のセッションを通す。NVENCがない環境でも動くよう、エンコーダーはlibx264（software）に
 * 差し替える（引数の組み立てはtranscode.tsで同じ）。ffmpegがない、またはlibx264・libx265がない環境では飛ばす。
 *   - 変換済みの番組：元の解像度の詰め替え（途中から）、720pへの変換
 *   - 放送画質：mockのmirakcのAPI（Range）から、先頭から・途中から・録画中の追いかけ
 *   - 放送画質：リングのファイルを直接
 */

const ffmpeg = resolveTool('ffmpeg');
const ffprobe = resolveTool('ffprobe');
/** あれば放送画質の記録をtsreadexに通す（本番と同じ）。なければ通さずに流す形を確かめる */
const tsreadex = resolveTool('tsreadex');
const encoders =
  ffmpeg === null ? '' : spawnSync(ffmpeg, ['-hide_banner', '-encoders']).stdout.toString();
const canRun =
  ffmpeg !== null &&
  ffprobe !== null &&
  encoders.includes('libx265') &&
  encoders.includes('libx264') &&
  encoders.includes('mpeg2video');

const RECORDER = 'ch_1';
const ID = 1_794_000_000;
const SECONDS = 30;

let base: string;
let archive: string;
let ringRoot: string;
let hls: string;
let hevc: string;
let broadcastTs: Buffer;
const mock = new MockMirakc();
let baseUrl: string;
const managers: SessionManager[] = [];

function makeTs(args: string[], dest: string): void {
  const made = spawnSync(
    ffmpeg ?? 'ffmpeg',
    [
      ...['-v', 'error', '-y'],
      ...['-f', 'lavfi', '-i', `testsrc=size=320x180:rate=30000/1001:duration=${SECONDS}`],
      ...['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${SECONDS}`],
      ...args,
      ...['-c:a', 'aac', '-b:a', '64k', '-f', 'mpegts', dest],
    ],
    { encoding: 'utf8' },
  );
  if (made.status !== 0) throw new Error(`テスト用のTSを作れなかった：${made.stderr}`);
}

beforeAll(async () => {
  if (!canRun) return;
  base = realpathSync(await mkdtemp(join(tmpdir(), 'mirune-hls-it-')));
  archive = join(base, 'archive');
  ringRoot = join(base, 'ring');
  hls = join(base, 'hls');
  hevc = join(archive, 'c', 'a.ts');
  await mkdir(join(archive, 'c'), { recursive: true });
  await mkdir(ringRoot);
  await mkdir(hls);
  makeTs(
    [
      ...[
        '-c:v',
        'libx265',
        '-preset',
        'ultrafast',
        '-x265-params',
        'keyint=45:min-keyint=45:log-level=error',
      ],
    ],
    hevc,
  );
  const mpeg2 = join(base, 'broadcast.ts');
  makeTs(['-c:v', 'mpeg2video', '-b:v', '2M', '-g', '15'], mpeg2);
  broadcastTs = await readFile(mpeg2);
  baseUrl = await mock.start();
});

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.stopAll();
  mock.reset();
});

afterAll(async () => {
  if (!canRun) return;
  await mock.stop();
  await rm(base, { recursive: true, force: true });
});

/** 開始のログ（timingsMs）を集める */
const startLogs: { timingsMs: Record<string, number> }[] = [];
const captureLog = pino(
  { level: 'info' },
  {
    write: (line: string) => {
      const entry = JSON.parse(line) as { msg?: string; timingsMs?: Record<string, number> };
      if (entry.msg === '再生を始めた' && entry.timingsMs !== undefined) {
        startLogs.push({ timingsMs: entry.timingsMs });
      }
    },
  },
);

function newManager(
  over: { maxSessions?: number; onTranscodingChange?: (count: number) => void } = {},
): SessionManager {
  const manager = new SessionManager({
    hlsDir: hls,
    maxSessions: over.maxSessions ?? 2,
    ...(over.onTranscodingChange === undefined
      ? {}
      : { onTranscodingChange: over.onTranscodingChange }),
    isHeavy: isHeavyRequest,
    idleMs: 60_000,
    start: createSessionStarter({
      ffmpeg: ffmpeg ?? 'ffmpeg',
      tsreadex,
      encoder: 'software',
      archiveRoot: archive,
      ringRoot,
      mirakc: createMirakcClient({ baseUrl }),
      log: pino({ level: 'silent' }),
      growing: { marginBytes: 188 * 100, idleMs: 3000 },
    }),
    log: captureLog,
  });
  managers.push(manager);
  return manager;
}

const converted = (over: Partial<Extract<StartSessionRequest, { source: 'converted' }>> = {}) =>
  ({
    source: 'converted',
    mediaId: 1,
    path: hevc,
    resolution: '1080p',
    sourceHeight: 1080,
    startSec: 0,
    codecs: ['hevc', 'h264'],
    ...over,
  }) satisfies StartSessionRequest;

const broadcast = (over: Partial<Extract<StartSessionRequest, { source: 'broadcast' }>> = {}) =>
  ({
    source: 'broadcast',
    mediaId: 2,
    recorder: RECORDER,
    recordId: ID,
    resolution: '720p',
    sourceHeight: 1080,
    startSec: 0,
    codecs: ['h264'],
    ...over,
  }) satisfies StartSessionRequest;

function addRecord(over: { recording?: boolean; size?: number; duration?: number } = {}) {
  mock.addRecorder({
    name: RECORDER,
    serviceId: 1,
    networkId: 1,
    mirakcServiceId: 100001,
    records: [
      {
        id: ID,
        program: {
          id: 1,
          eventId: 1,
          serviceId: 1,
          networkId: 1,
          startAt: ID * 1000,
          duration: 1_800_000,
        },
        startTime: ID * 1000,
        duration: over.duration ?? SECONDS * 1000,
        size: over.size ?? broadcastTs.length,
        recording: over.recording ?? false,
      },
    ],
  });
  mock.streams.set(`${RECORDER}/${ID}`, broadcastTs);
}

async function waitForEnd(dir: string, timeoutMs = 40_000): Promise<string> {
  const limit = Date.now() + timeoutMs;
  let text = '';
  while (Date.now() < limit) {
    text = await readFile(join(dir, 'index.m3u8'), 'utf8').catch(() => '');
    if (text.includes('#EXT-X-ENDLIST')) return text;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`ENDLISTが付かなかった\n${text}`);
}

const totalSeconds = (playlist: string): number =>
  [...playlist.matchAll(/#EXTINF:([\d.]+)/g)].reduce((sum, m) => sum + Number(m[1]), 0);

/** 初期化ファイルと最初の断片をつないで、映像の形を調べる */
async function probeVideo(dir: string): Promise<{ codec: string; width: number; height: number }> {
  const joined = join(dir, 'probe.mp4');
  await writeFile(
    joined,
    Buffer.concat([
      await readFile(join(dir, 'init.mp4')),
      await readFile(join(dir, 'seg_00000.m4s')),
    ]),
  );
  const out = spawnSync(
    ffprobe ?? 'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=codec_name,width,height',
      '-of',
      'json',
      joined,
    ],
    { encoding: 'utf8' },
  );
  const stream = (
    JSON.parse(out.stdout) as { streams: { codec_name: string; width: number; height: number }[] }
  ).streams[0];
  if (stream === undefined) throw new Error(`映像が読めない：${out.stderr}`);
  return { codec: stream.codec_name, width: stream.width, height: stream.height };
}

describe.skipIf(!canRun)('映像を変換している間だけ数える（視聴中は変換の同時数を減らす）', () => {
  it('詰め替えだけの再生は数えず、映像を変換する再生は数える', async () => {
    const counts: number[] = [];
    const manager = newManager({
      maxSessions: 3,
      onTranscodingChange: (count) => counts.push(count),
    });
    const copy = await manager.start(converted());
    expect(counts).toEqual([]);
    const low = await manager.start(converted({ mediaId: 2, resolution: '720p' }));
    expect(counts[0]).toBe(1);
    await manager.end(low.sessionId);
    await manager.end(copy.sessionId);
    expect(manager.transcodingCount).toBe(0);
    expect(counts[counts.length - 1]).toBe(0);
    addRecord();
    const fromBroadcast = await manager.start(broadcast());
    expect(counts[counts.length - 1]).toBe(1);
    await manager.end(fromBroadcast.sessionId);
    expect(counts[counts.length - 1]).toBe(0);
  }, 90_000);
});

describe.skipIf(!canRun)('変換済みの番組（コーデック）', () => {
  it('HEVCを再生できる端末：低い解像度はHEVC（hvc1）に変換する。元の解像度は詰め替えのまま', async () => {
    const manager = newManager({ maxSessions: 3 });
    const low = await manager.start(converted({ resolution: '720p', codecs: ['hevc', 'h264'] }));
    expect(low.codec).toBe('hevc');
    await waitForEnd(join(hls, low.sessionId));
    expect(await probeVideo(join(hls, low.sessionId))).toEqual({
      codec: 'hevc',
      width: 1280,
      height: 720,
    });
    expect(
      (await readFile(join(hls, low.sessionId, 'init.mp4'))).includes(Buffer.from('hvc1')),
    ).toBe(true);
    const copy = await manager.start(converted({ mediaId: 5, codecs: ['hevc', 'h264'] }));
    expect(copy.codec).toBe('hevc');
  }, 90_000);

  it('HEVCを再生できない端末：元の解像度でも、その場でH.264に変換する（H.264のファイルは作らない）', async () => {
    const manager = newManager({ maxSessions: 3 });
    const started = await manager.start(converted({ codecs: ['h264'] }));
    expect(started.codec).toBe('h264');
    const dir = join(hls, started.sessionId);
    await waitForEnd(dir);
    expect(await probeVideo(dir)).toMatchObject({ codec: 'h264' });
    // 変換はGPUの負荷が重いので1本ずつ：2本目の変換は断る
    const busy = await manager
      .start(converted({ mediaId: 6, codecs: ['h264'] }))
      .catch((error: unknown) => error);
    expect((busy as StreamerFailure).code).toBe('transcode_busy');
    // 元の解像度の詰め替え（HEVCを再生できる端末）は通る
    await expect(manager.start(converted({ mediaId: 7 }))).resolves.toBeDefined();
  }, 90_000);

  it('HEVCを止める設定（hevcEnabled: false）では、HEVCを再生できる端末にもH.264で送る', async () => {
    const manager = new SessionManager({
      hlsDir: hls,
      maxSessions: 2,
      isHeavy: isHeavyRequest,
      idleMs: 60_000,
      start: createSessionStarter({
        ffmpeg: ffmpeg ?? 'ffmpeg',
        encoder: 'software',
        hevcEnabled: false,
        archiveRoot: archive,
        ringRoot,
        mirakc: createMirakcClient({ baseUrl }),
        log: pino({ level: 'silent' }),
      }),
      log: pino({ level: 'silent' }),
    });
    managers.push(manager);
    const started = await manager.start(
      converted({ resolution: '720p', codecs: ['hevc', 'h264'] }),
    );
    expect(started.codec).toBe('h264');
  }, 90_000);
});

describe.skipIf(!canRun)('変換済みの番組', () => {
  it('元の解像度：詰め替えのまま（HEVC）。終えるとディレクトリが消える', async () => {
    const manager = newManager();
    const started = await manager.start(converted());
    const dir = join(hls, started.sessionId);
    expect(started).toMatchObject({ originSec: 0, reader: 'file', recording: false });
    const playlist = await readFile(join(dir, 'index.m3u8'), 'utf8');
    expect(playlist).toContain('#EXT-X-MAP:URI="init.mp4"');
    // 引き渡した時点で、マスターのプレイリスト（映像と音声のCODECSと、メディアのプレイリストへの参照）がある
    const master = await readFile(join(dir, 'master.m3u8'), 'utf8');
    expect(master).toMatch(/#EXT-X-STREAM-INF:.*CODECS="hvc1\.[^"]*,mp4a\.40\.2"/);
    expect(master.split('\n')).toContain('index.m3u8');
    expect((await readFile(join(dir, 'init.mp4'))).includes(Buffer.from('hvc1'))).toBe(true);
    expect(totalSeconds(await waitForEnd(dir))).toBeGreaterThan(SECONDS - 3);

    await manager.end(started.sessionId);
    expect(existsSync(dir)).toBe(false);
  }, 60_000);

  it('途中から始める：短くなり、位置はoriginSecとして返る', async () => {
    const manager = newManager();
    const started = await manager.start(converted({ startSec: 15 }));
    expect(started.originSec).toBe(15);
    const playlist = await waitForEnd(join(hls, started.sessionId));
    expect(totalSeconds(playlist)).toBeLessThan(SECONDS - 10);
    expect(totalSeconds(playlist)).toBeGreaterThan(5);
  }, 60_000);

  it('720p：H.264の1280×720に変換する。もう1本の低い解像度はtranscode_busy、元の解像度は通る', async () => {
    const manager = newManager({ maxSessions: 3 });
    const first = await manager.start(converted({ resolution: '720p', codecs: ['h264'] }));
    await waitForEnd(join(hls, first.sessionId));
    expect(await probeVideo(join(hls, first.sessionId))).toEqual({
      codec: 'h264',
      width: 1280,
      height: 720,
    });
    const busy = await manager
      .start(converted({ resolution: '480p', mediaId: 3 }))
      .catch((error: unknown) => error);
    expect(busy).toBeInstanceOf(StreamerFailure);
    expect((busy as StreamerFailure).code).toBe('transcode_busy');
    await expect(manager.start(converted({ mediaId: 4 }))).resolves.toBeDefined();
  }, 90_000);

  it('解像度の切り替え：replacesで先に終え、同じ位置から別の解像度で始まる', async () => {
    const manager = newManager({ maxSessions: 1 });
    const first = await manager.start(converted({ resolution: '720p' }));
    const second = await manager.start(
      converted({ resolution: '480p', startSec: 12, replaces: first.sessionId }),
    );
    expect(existsSync(join(hls, first.sessionId))).toBe(false);
    expect(second.originSec).toBe(12);
    await waitForEnd(join(hls, second.sessionId));
    expect(await probeVideo(join(hls, second.sessionId))).toMatchObject({
      width: 854,
      height: 480,
    });
  }, 90_000);
});

describe.skipIf(!canRun)('放送画質（コーデック）', () => {
  it('HEVCを再生できる端末にはHEVC（hvc1）で送る。できない端末にはH.264', async () => {
    addRecord();
    const manager = newManager({ maxSessions: 2 });
    const hevc = await manager.start(broadcast({ codecs: ['hevc', 'h264'] }));
    expect(hevc.codec).toBe('hevc');
    const dir = join(hls, hevc.sessionId);
    await waitForEnd(dir);
    expect(await probeVideo(dir)).toEqual({ codec: 'hevc', width: 1280, height: 720 });
    expect((await readFile(join(dir, 'init.mp4'))).includes(Buffer.from('hvc1'))).toBe(true);
    const h264 = await manager.start(broadcast({ mediaId: 9, codecs: ['h264'] }));
    expect(h264.codec).toBe('h264');
  }, 90_000);
});

describe.skipIf(!canRun)('放送画質（mirakcのAPIから）', () => {
  it('先頭から：MPEG-2をH.264の720pに変換して、最後までHLSにする', async () => {
    addRecord();
    const manager = newManager();
    const started = await manager.start(broadcast());
    expect(started).toMatchObject({
      originSec: 0,
      reader: 'api',
      recording: false,
      readableSec: null,
    });
    const dir = join(hls, started.sessionId);
    const playlist = await waitForEnd(dir);
    expect(totalSeconds(playlist)).toBeGreaterThan(SECONDS - 3);
    expect(await probeVideo(dir)).toEqual({ codec: 'h264', width: 1280, height: 720 });
    expect(mock.streamRanges[0]).toBe('bytes=0-');
  }, 90_000);

  it('元の解像度（1080p）：縮小せず、元の大きさのままH.264にする', async () => {
    addRecord();
    const manager = newManager();
    const started = await manager.start(broadcast({ resolution: '1080p' }));
    const dir = join(hls, started.sessionId);
    await waitForEnd(dir);
    expect(await probeVideo(dir)).toEqual({ codec: 'h264', width: 320, height: 180 });
  }, 90_000);

  it('開始の内訳をログに出す：位置を決めるまで、最初の断片まで、ffmpegの入力の解析とエンコーダーが開くまで', async () => {
    addRecord();
    startLogs.length = 0;
    const manager = newManager();
    const started = await manager.start(broadcast({ startSec: 12 }));
    await waitForEnd(join(hls, started.sessionId));
    const timings = startLogs.at(-1)?.timingsMs;
    expect(timings).toBeDefined();
    for (const key of [
      'replaced',
      'prepare',
      'firstSegment',
      'total',
      'ring',
      'reader',
      'locate',
      'probes',
      'feedFirstChunk',
      'ffmpegInput',
      'ffmpegOutput',
    ]) {
      expect(typeof timings?.[key], key).toBe('number');
    }
    expect(timings?.total).toBeGreaterThanOrEqual(timings?.firstSegment ?? Number.MAX_VALUE);
  }, 90_000);

  it('途中から：時刻からバイト位置を推定して補正し、Rangeの開始バイトで読む', async () => {
    addRecord();
    const manager = newManager();
    const started = await manager.start(broadcast({ startSec: 18 }));
    // 目標の手前（最初のPTSが読めた位置）から始まる
    expect(started.originSec).toBeGreaterThan(12);
    expect(started.originSec).toBeLessThanOrEqual(18.5);
    const playlist = await waitForEnd(join(hls, started.sessionId));
    expect(totalSeconds(playlist)).toBeLessThan(SECONDS - started.originSec + 3);
    expect(totalSeconds(playlist)).toBeGreaterThan(SECONDS - started.originSec - 4);
    const last = mock.streamRanges.at(-1);
    expect(last).toMatch(/^bytes=\d+-$/);
    expect(last).not.toBe('bytes=0-');
  }, 90_000);

  it('録画中の番組を始めから：伸びた分を続けて読み、記録が終わるとENDLISTが付く', async () => {
    const half = Math.floor(broadcastTs.length / 2 / 188) * 188;
    addRecord({ recording: true, size: half, duration: 15_000 });
    const manager = newManager();
    const started = await manager.start(broadcast());
    expect(started).toMatchObject({ reader: 'api', recording: true });
    expect(started.readableSec).toBe(15);
    expect(started.delaySec).toBeGreaterThan(0);

    const dir = join(hls, started.sessionId);
    await new Promise((r) => setTimeout(r, 2500));
    // 書き込み済みの分だけでは終わらない
    expect(await readFile(join(dir, 'index.m3u8'), 'utf8')).not.toContain('#EXT-X-ENDLIST');
    const live = mock.recorders.get(RECORDER)?.records[0];
    if (live === undefined) throw new Error('記録がない');
    Object.assign(live, { recording: false, size: broadcastTs.length, duration: SECONDS * 1000 });
    const playlist = await waitForEnd(dir);
    expect(totalSeconds(playlist)).toBeGreaterThan(SECONDS - 3);
    expect(await manager.info(started.sessionId)).toMatchObject({
      recording: false,
      readableSec: null,
    });
  }, 90_000);

  it('記録が見つからなければsource_unavailableで、席を空ける', async () => {
    const manager = newManager({ maxSessions: 1 });
    const error = await manager.start(broadcast()).catch((e: unknown) => e);
    expect((error as StreamerFailure).code).toBe('source_unavailable');
    expect(manager.size).toBe(0);
  });

  it('mirakcにつながらない構成（MIRAKC_A_URLなし）でもsource_unavailable', async () => {
    const manager = new SessionManager({
      hlsDir: hls,
      maxSessions: 1,
      idleMs: 60_000,
      start: createSessionStarter({
        ffmpeg: ffmpeg ?? 'ffmpeg',
        tsreadex,
        encoder: 'software',
        archiveRoot: archive,
        ringRoot,
        mirakc: null,
        log: pino({ level: 'silent' }),
      }),
      log: pino({ level: 'silent' }),
    });
    const error = await manager.start(broadcast()).catch((e: unknown) => e);
    expect((error as StreamerFailure).code).toBe('source_unavailable');
  });
});

describe.skipIf(!canRun)('放送画質（リングを直接）', () => {
  async function writeRing(): Promise<{ tsFile: string; dataFile: string }> {
    const pad = Buffer.alloc(188 * 400, 0);
    const tsFile = join(ringRoot, 'ring.ts');
    const dataFile = join(ringRoot, 'ring.json');
    await writeFile(tsFile, Buffer.concat([pad, broadcastTs, Buffer.alloc(188 * 100)]));
    await writeFile(
      dataFile,
      JSON.stringify({
        chunk_size: 188,
        max_chunks: 1,
        records: { [String(ID)]: { start: { timestamp: ID * 1000, pos: pad.length } } },
        points: [],
      }),
    );
    return { tsFile, dataFile };
  }

  it('同じマシンにリングがあれば、ファイルから直接読む（APIのstreamは使わない）', async () => {
    addRecord();
    const ring = await writeRing();
    const manager = newManager();
    const started = await manager.start(broadcast({ ring, startSec: 10 }));
    expect(started.reader).toBe('ring');
    expect(started.originSec).toBeGreaterThan(5);
    await waitForEnd(join(hls, started.sessionId));
    expect(mock.streamRequests).toBe(0);
  }, 90_000);

  it('リングの場所が置き場の外、または記録がdata-fileにないときは、APIで読む', async () => {
    addRecord();
    const outside = join(base, 'outside.ts');
    await writeFile(outside, Buffer.alloc(188));
    const manager = newManager({ maxSessions: 3 });
    const a = await manager.start(broadcast({ ring: { tsFile: outside, dataFile: outside } }));
    expect(a.reader).toBe('api');
    const ring = await writeRing();
    await writeFile(ring.dataFile, JSON.stringify({ records: {} }));
    const b = await manager.start(broadcast({ ring, mediaId: 9 }));
    expect(b.reader).toBe('api');
  }, 90_000);
});

describe.skipIf(!canRun)('放送画質（コピーと、全録から外した局のリング）', () => {
  /** orphan/ に移したリングの形：折り返しをまたぐ位置から記録が始まる */
  async function writeOrphanRing(): Promise<{ tsFile: string; dataFile: string; size: number }> {
    const dir = join(ringRoot, 'orphan');
    await mkdir(dir, { recursive: true });
    const tsFile = join(dir, '100001.ts.1794000000');
    const dataFile = join(dir, '100001.json.1794000000');
    const head = Buffer.alloc(188 * 300, 0);
    const tail = Buffer.alloc(188 * 100, 0);
    // 記録を前半と後半に分け、ファイルの終わりに前半、先頭に後半を置く（記録の先頭の位置から読むと折り返す）
    const split = Math.floor(broadcastTs.length / 188 / 2) * 188;
    // ファイル = [記録の後半][空き][空き][記録の前半]。記録の先頭は「前半」の位置で、終わりで0に折り返す
    const file = Buffer.concat([
      broadcastTs.subarray(split),
      head,
      tail,
      broadcastTs.subarray(0, split),
    ]);
    await writeFile(tsFile, file);
    const pos = broadcastTs.length - split + head.length + tail.length;
    await writeFile(
      dataFile,
      JSON.stringify({
        chunk_size: 188,
        max_chunks: 1,
        records: { [String(ID)]: { start: { timestamp: ID * 1000, pos } } },
        points: [],
      }),
    );
    return { tsFile, dataFile, size: broadcastTs.length };
  }

  it('コピー（archiveのファイル）：先頭から最後まで変換してHLSにする。mirakcのAPIは使わない', async () => {
    const copy = join(archive, 'c', 'broadcast-copy.ts');
    await writeFile(copy, broadcastTs);
    const manager = newManager();
    const started = await manager.start({
      source: 'broadcast_copy',
      mediaId: 20,
      path: copy,
      durationSec: SECONDS,
      resolution: '720p',
      sourceHeight: 1080,
      startSec: 0,
      codecs: ['h264'],
    });
    expect(started.reader).toBe('file');
    expect(started.recording).toBe(false);
    const playlist = await waitForEnd(join(hls, started.sessionId));
    expect(totalSeconds(playlist)).toBeGreaterThan(SECONDS - 3);
    expect(mock.streamRequests).toBe(0);
  }, 90_000);

  it('伸びているファイル（録画中の予約）：書き足されるのを追い、書き込みが止まったら閉じる', async () => {
    const file = join(archive, 'c', 'growing.ts');
    const half = Math.floor(broadcastTs.length / 2 / 188) * 188;
    await writeFile(file, broadcastTs.subarray(0, half));
    const manager = newManager();
    const started = await manager.start({
      source: 'broadcast_copy',
      mediaId: 22,
      path: file,
      durationSec: SECONDS,
      growing: true,
      resolution: '720p',
      sourceHeight: 1080,
      startSec: 0,
      codecs: ['h264'],
    });
    expect(started.reader).toBe('file');
    expect(started.recording).toBe(true);
    await new Promise((r) => setTimeout(r, 1500));
    await appendFile(file, broadcastTs.subarray(half));
    const playlist = await waitForEnd(join(hls, started.sessionId));
    expect(totalSeconds(playlist)).toBeGreaterThan(SECONDS - 5);
  }, 90_000);

  it('コピーの途中から：時刻からバイト位置を推定して始める', async () => {
    const copy = join(archive, 'c', 'broadcast-copy2.ts');
    await writeFile(copy, broadcastTs);
    const manager = newManager();
    const started = await manager.start({
      source: 'broadcast_copy',
      mediaId: 21,
      path: copy,
      durationSec: SECONDS,
      resolution: '720p',
      sourceHeight: 1080,
      startSec: 12,
      codecs: ['h264'],
    });
    expect(started.originSec).toBeGreaterThan(8);
    await waitForEnd(join(hls, started.sessionId));
  }, 90_000);

  it('コピーがarchiveの外、またはなければ再生を始められない', async () => {
    const outside = join(base, 'outside-copy.ts');
    await writeFile(outside, broadcastTs);
    const manager = newManager();
    const request = {
      source: 'broadcast_copy' as const,
      mediaId: 22,
      durationSec: SECONDS,
      resolution: '720p' as const,
      sourceHeight: 1080,
      startSec: 0,
      codecs: ['h264' as const],
    };
    const rejected = await manager.start({ ...request, path: outside }).catch((e: unknown) => e);
    expect((rejected as StreamerFailure).code).toBe('invalid_path');
    const missing = await manager
      .start({ ...request, path: join(archive, 'c', 'nothing.ts') })
      .catch((e: unknown) => e);
    expect((missing as StreamerFailure).code).toBe('source_unavailable');
  });

  it('全録から外した局：orphan/ のリング（折り返しをまたぐ記録）を直接読んで再生する', async () => {
    const ring = await writeOrphanRing();
    const manager = newManager();
    const started = await manager.start({
      source: 'broadcast_detached',
      mediaId: 23,
      recordId: ID,
      ring: { tsFile: ring.tsFile, dataFile: ring.dataFile },
      sizeBytes: ring.size,
      durationSec: SECONDS,
      resolution: '720p',
      sourceHeight: 1080,
      startSec: 0,
      codecs: ['h264'],
    });
    expect(started.reader).toBe('ring');
    const playlist = await waitForEnd(join(hls, started.sessionId));
    expect(totalSeconds(playlist)).toBeGreaterThan(SECONDS - 3);
    expect(mock.streamRequests).toBe(0);
  }, 90_000);

  it('全録から外した局のリングがこのマシンにない（分けた構成）、またはなければring_unreadable。記録がなければsource_unavailable', async () => {
    const ring = await writeOrphanRing();
    const manager = newManager({ maxSessions: 3 });
    const request = {
      source: 'broadcast_detached' as const,
      mediaId: 24,
      recordId: ID,
      sizeBytes: ring.size,
      durationSec: SECONDS,
      resolution: '720p' as const,
      sourceHeight: 1080,
      startSec: 0,
      codecs: ['h264' as const],
    };
    const gone = await manager
      .start({
        ...request,
        ring: {
          tsFile: join(ringRoot, 'orphan', '999.ts.1794000000'),
          dataFile: join(ringRoot, 'orphan', '999.json.1794000000'),
        },
      })
      .catch((e: unknown) => e);
    expect((gone as StreamerFailure).code).toBe('ring_unreadable');
    const unknownRecord = await manager
      .start({
        ...request,
        recordId: ID + 1,
        ring: { tsFile: ring.tsFile, dataFile: ring.dataFile },
      })
      .catch((e: unknown) => e);
    expect((unknownRecord as StreamerFailure).code).toBe('source_unavailable');
    const outside = join(base, 'outside-ring.ts');
    await writeFile(outside, Buffer.alloc(188));
    const rejected = await manager
      .start({ ...request, ring: { tsFile: outside, dataFile: outside } })
      .catch((e: unknown) => e);
    expect((rejected as StreamerFailure).code).toBe('invalid_path');
  });
});

/*
 * 番組の切れ目で切れた記録は、最後のAACフレームが途中で欠けている。ffmpegはそれをそのまま最後の断片に書くので、
 * ブラウザの復号器が最後で止まる。
 * 作り物のTSをADTSフレームの途中（パケットの境）で切って同じ形にし、ffmpegが書き終えたあとに
 * 最後の断片の末尾の音声サンプルが落ちていることを確かめる
 */

/**
 * TSを、音声のどれかのADTSフレームの途中（ヘッダーの16バイト後。ヘッダーは無事なのでaac_adtstoascは通す）で
 * 終わるように、パケットの境で切る
 */
function cutInsideAacFrame(ts: Buffer, audioPid: number): Buffer {
  // 音声のESを集め、ESのバイトごとに元のパケットの番号を覚える
  const es: number[] = [];
  const packetOf: number[] = [];
  for (let i = 0; i < Math.floor(ts.length / 188); i += 1) {
    const at = i * 188;
    const pid = ((ts[at + 1]! & 0x1f) << 8) | ts[at + 2]!;
    const control = (ts[at + 3]! >> 4) & 3;
    if (pid !== audioPid || (control & 1) === 0) continue;
    let start = (control & 2) === 0 ? at + 4 : at + 5 + ts[at + 4]!;
    // PESヘッダー：00 00 01 stream_id length(2) flags(2) header_length(1) …
    if ((ts[at + 1]! & 0x40) !== 0) start += 9 + ts[start + 8]!;
    for (let p = start; p < at + 188; p += 1) {
      es.push(ts[p]!);
      packetOf.push(i);
    }
  }
  const frames: { start: number; length: number }[] = [];
  for (let p = 0; p + 7 <= es.length;) {
    if (es[p] !== 0xff || (es[p + 1]! & 0xf6) !== 0xf0) throw new Error('ADTSの同期が外れた');
    const length = ((es[p + 3]! & 3) << 11) | (es[p + 4]! << 3) | (es[p + 5]! >> 5);
    if (p + length > es.length) break;
    frames.push({ start: p, length });
    p += length;
  }
  // 後ろから、ヘッダーの16バイト後のパケットで終わらないフレームを選び、そのパケットの直後で切る
  for (let k = frames.length - 1; k >= 0; k -= 1) {
    const frame = frames[k]!;
    const cutPacket = packetOf[frame.start + 16]!;
    if (packetOf[frame.start + frame.length - 1]! > cutPacket) {
      return ts.subarray(0, (cutPacket + 1) * 188);
    }
  }
  throw new Error('切る位置が見つからない');
}

/**
 * 音声のある最後の断片を初期化ファイルとつないで、音声のサンプルの大きさと、ffmpegで復号できるかを見る
 * （変換では、入力の終わりで出る最後の映像フレームだけの断片が末尾に付くことがある）
 */
async function lastSegmentAudio(dir: string): Promise<{ sizes: number[]; decodes: boolean }> {
  const playlist = await readFile(join(dir, 'index.m3u8'), 'utf8');
  const names = [...playlist.matchAll(/^(seg_\d{5}\.m4s)$/gm)].map((m) => m[1]!).reverse();
  const joined = join(dir, 'last-probe.mp4');
  let sizes: number[] = [];
  for (const name of names) {
    await writeFile(
      joined,
      Buffer.concat([await readFile(join(dir, 'init.mp4')), await readFile(join(dir, name))]),
    );
    const probed = spawnSync(
      ffprobe ?? 'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'a:0',
        '-show_entries',
        'packet=size',
        '-of',
        'csv=p=0',
        joined,
      ],
      { encoding: 'utf8' },
    );
    sizes = probed.stdout
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => Number(line.replace(/,$/, '')));
    if (sizes.length > 0) break;
  }
  if (sizes.length === 0) throw new Error('音声のある断片がない');
  const decoded = spawnSync(
    ffmpeg ?? 'ffmpeg',
    ['-v', 'error', '-nostdin', '-xerror', '-i', joined, '-map', '0:a:0', '-f', 'null', '-'],
    { encoding: 'utf8' },
  );
  return { sizes, decodes: decoded.status === 0 };
}

/** ffmpegが書き終えた直後は、まだ末尾を直す前のことがあるので、復号できるまで少し待つ */
async function waitForTrimmed(dir: string): Promise<{ sizes: number[]; decodes: boolean }> {
  const limit = Date.now() + 5000;
  let result = await lastSegmentAudio(dir);
  while (!result.decodes && Date.now() < limit) {
    await new Promise((r) => setTimeout(r, 100));
    result = await lastSegmentAudio(dir);
  }
  return result;
}

const audioPidOf = (ts: Buffer): number => {
  const pid = readProgramMap(ts.subarray(0, 1024 * 1024))?.audios[0]?.pid;
  if (pid === undefined) throw new Error('音声のPIDが読めない');
  return pid;
};

describe.skipIf(!canRun)('入力の終わりで切れたAACフレーム（番組の最後）', () => {
  it('変換済み（映像は詰め替え）：音声は変換し直すので、欠けたフレームは出ない。最後の断片の音声が復号できる', async () => {
    const cut = join(archive, 'c', 'cut.ts');
    const full = await readFile(hevc);
    await writeFile(cut, cutInsideAacFrame(full, audioPidOf(full)));
    const manager = newManager();
    const started = await manager.start(converted({ path: cut }));
    const dir = join(hls, started.sessionId);
    await waitForEnd(dir);
    const after = await waitForTrimmed(dir);
    expect(after.decodes).toBe(true);
    expect(after.sizes.length).toBeGreaterThan(1);
  }, 60_000);

  it('放送画質（変換）：音声は変換し直すが、末尾の扱いは同じ。最後の断片の音声が復号できる', async () => {
    const cut = cutInsideAacFrame(broadcastTs, audioPidOf(broadcastTs));
    addRecord({ size: cut.length });
    mock.streams.set(`${RECORDER}/${ID}`, cut);
    const manager = newManager();
    const started = await manager.start(broadcast());
    const dir = join(hls, started.sessionId);
    await waitForEnd(dir);
    const after = await waitForTrimmed(dir);
    expect(after.decodes).toBe(true);
    expect(after.sizes.length).toBeGreaterThan(1);
  }, 90_000);
});

/*
 * 受信の欠け（記録の途中でパケットが抜ける）。欠けの直前のAACフレームは途中で切れ、欠けの直後は音声のPESの途中から
 * 始まる。音声を詰め替えると、途中で切れたフレームがそのまま断片に入り、ブラウザの復号が止まる
 * （ChromeはPIPELINE_ERROR_DECODE）。放送画質は音声を変換し直すので、壊れたフレームは復号の段で捨てられる
 */

/** 初期化ファイルと全部の断片をつないで、音声の形と、ffmpegでエラーなく復号できるかを見る */
async function probeAllAudio(
  dir: string,
  playlist: string,
): Promise<{
  codec: string;
  profile: string;
  sampleRate: number;
  channels: number;
  decodes: boolean;
}> {
  const names = [...playlist.matchAll(/^(seg_\d{5}\.m4s)$/gm)].map((m) => m[1]!);
  const joined = join(dir, 'all-probe.mp4');
  await writeFile(
    joined,
    Buffer.concat([
      await readFile(join(dir, 'init.mp4')),
      ...(await Promise.all(names.map((name) => readFile(join(dir, name))))),
    ]),
  );
  const out = spawnSync(
    ffprobe ?? 'ffprobe',
    [
      ...['-v', 'error', '-select_streams', 'a:0'],
      ...['-show_entries', 'stream=codec_name,profile,sample_rate,channels', '-of', 'json'],
      joined,
    ],
    { encoding: 'utf8' },
  );
  const stream = (
    JSON.parse(out.stdout) as {
      streams: { codec_name: string; profile: string; sample_rate: string; channels: number }[];
    }
  ).streams[0];
  if (stream === undefined) throw new Error(`音声が読めない：${out.stderr}`);
  const decoded = spawnSync(
    ffmpeg ?? 'ffmpeg',
    ['-v', 'error', '-nostdin', '-xerror', '-i', joined, '-map', '0:a:0', '-f', 'null', '-'],
    { encoding: 'utf8' },
  );
  return {
    codec: stream.codec_name,
    profile: stream.profile,
    sampleRate: Number(stream.sample_rate),
    channels: stream.channels,
    decodes: decoded.status === 0 && decoded.stderr === '',
  };
}

describe.skipIf(!canRun)('放送画質の音声（変換し直す）', () => {
  it('初期化ファイルの音声の設定は、符号化器が書いたAAC-LC・48kHz・ステレオ', async () => {
    addRecord();
    const manager = newManager();
    const started = await manager.start(broadcast());
    const dir = join(hls, started.sessionId);
    const audio = await probeAllAudio(dir, await waitForEnd(dir));
    expect(audio).toEqual({
      codec: 'aac',
      profile: 'LC',
      sampleRate: 48000,
      channels: 2,
      decodes: true,
    });
  }, 90_000);

  it('記録の途中にパケットの欠けがあっても、壊れた音声のフレームを断片に入れない（全部の断片が復号できる）', async () => {
    const packets = Math.floor(broadcastTs.length / 188);
    // 前半はAACフレームの途中で終わるように切り、3割ほど先のパケットからつなぐ
    const head = cutInsideAacFrame(
      broadcastTs.subarray(0, Math.floor(packets * 0.4) * 188),
      audioPidOf(broadcastTs),
    );
    const holed = Buffer.concat([head, broadcastTs.subarray(Math.floor(packets * 0.7) * 188)]);
    addRecord({ size: holed.length });
    mock.streams.set(`${RECORDER}/${ID}`, holed);
    const manager = newManager();
    const started = await manager.start(broadcast());
    const dir = join(hls, started.sessionId);
    const audio = await probeAllAudio(dir, await waitForEnd(dir));
    expect(audio.decodes).toBe(true);
    expect(audio.profile).toBe('LC');
  }, 90_000);

  /** 前半がステレオ、後半が5.1chの記録（同じPIDのまま、音声の形だけが途中で変わる。CMと本編の切り替わり） */
  function makeChannelChangeTs(): Buffer {
    const part = (layout: string, offsetSec: number): Buffer => {
      const made = spawnSync(
        ffmpeg ?? 'ffmpeg',
        [
          ...['-v', 'error', '-y'],
          ...['-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=30000/1001:duration=6'],
          ...['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=6'],
          ...['-c:v', 'mpeg2video', '-b:v', '2M', '-g', '15'],
          ...['-af', `aformat=channel_layouts=${layout}`, '-c:a', 'aac', '-b:a', '128k'],
          ...['-output_ts_offset', String(offsetSec), '-f', 'mpegts', 'pipe:1'],
        ],
        { maxBuffer: 64 * 1024 * 1024 },
      );
      if (made.status !== 0)
        throw new Error(`テスト用のTSを作れなかった：${made.stderr.toString()}`);
      return made.stdout;
    };
    return Buffer.concat([part('stereo', 0), part('5.1', 6)]);
  }

  /** 全部の断片を復号して、フレームごとのチャンネル数の種類を返す */
  function channelCounts(dir: string): number[] {
    const out = spawnSync(
      ffprobe ?? 'ffprobe',
      [
        ...['-v', 'error', '-select_streams', 'a:0'],
        ...['-show_entries', 'frame=channels', '-of', 'csv=p=0'],
        join(dir, 'all-probe.mp4'),
      ],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
    return [
      ...new Set(
        out.stdout
          .split('\n')
          .filter((line) => line !== '')
          .map(Number),
      ),
    ];
  }

  it.each([{ audioChannels: 6 as const }, { audioChannels: 2 as const }])(
    '途中で入力のチャンネル数が変わっても、出力は始めに決めた$audioChannelsチャンネルのまま',
    async ({ audioChannels }) => {
      const changing = makeChannelChangeTs();
      addRecord({ size: changing.length, duration: 12_000 });
      mock.streams.set(`${RECORDER}/${ID}`, changing);
      const manager = newManager();
      const started = await manager.start(broadcast({ audioChannels }));
      const dir = join(hls, started.sessionId);
      const playlist = await waitForEnd(dir);
      // 前半と後半の両方が出ている（形が変わったところで止まっていない）
      expect(totalSeconds(playlist)).toBeGreaterThan(10);
      const audio = await probeAllAudio(dir, playlist);
      expect(audio).toMatchObject({
        codec: 'aac',
        profile: 'LC',
        channels: audioChannels,
        decodes: true,
      });
      expect(channelCounts(dir)).toEqual([audioChannels]);
    },
    90_000,
  );
});

/** 映像のフレームを、縮小した灰色の画素と時刻で読む。copytsなら入力の時刻のまま */
function grayFrames(path: string, copyts: boolean): { t: number; px: Buffer }[] {
  const W = 32;
  const H = 18;
  const out = spawnSync(
    ffmpeg ?? 'ffmpeg',
    [
      ...['-v', 'info', '-nostats', ...(copyts ? ['-copyts'] : []), '-i', path],
      ...['-map', '0:v:0', '-fps_mode', 'passthrough'],
      ...['-vf', `showinfo,scale=${W}:${H},format=gray`, '-f', 'rawvideo', 'pipe:1'],
    ],
    { maxBuffer: 256 * 1024 * 1024 },
  );
  const times = [...out.stderr.toString().matchAll(/pts_time:([-\d.]+)/g)].map((m) => Number(m[1]));
  const size = W * H;
  return times
    .slice(0, Math.floor(out.stdout.length / size))
    .map((t, i) => ({ t, px: out.stdout.subarray(i * size, (i + 1) * size) }))
    .sort((a, b) => a.t - b.t);
}

const mse = (a: Buffer, b: Buffer): number => {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += ((a[i] ?? 0) - (b[i] ?? 0)) ** 2;
  return sum / a.length;
};

describe.skipIf(!canRun)('放送画質の時間軸（音声が映像より先に始まる録画）', () => {
  /** 放送のように、同じ位置から読むと音声のPTSが映像より0.4秒早いTS */
  let leadTs: Buffer;
  let leadPath: string;

  beforeAll(async () => {
    if (!canRun) return;
    leadPath = join(base, 'lead.ts');
    const made = spawnSync(
      ffmpeg,
      [
        ...['-v', 'error', '-y', '-itsoffset', '0.4'],
        ...['-f', 'lavfi', '-i', `testsrc=size=320x180:rate=30000/1001:duration=${SECONDS}`],
        ...['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${SECONDS}`],
        ...['-map', '0:v', '-map', '1:a', '-c:v', 'mpeg2video', '-b:v', '2M', '-g', '15'],
        ...['-c:a', 'aac', '-b:a', '64k', '-f', 'mpegts', leadPath],
      ],
      { encoding: 'utf8' },
    );
    if (made.status !== 0) throw new Error(`テスト用のTSを作れなかった：${made.stderr}`);
    leadTs = await readFile(leadPath);
  });

  /**
   * セッションの出力の時刻atSecの絵が、記録の映像の時間軸（最初の映像PTSを0秒）のどこの絵かを調べ、
   * originSec + atSec とのずれ（秒）を返す。音声の先行分を除かないと、約−0.4秒になる
   */
  async function offsetOf(startSec: number, atSec: number): Promise<number> {
    addRecord({ size: leadTs.length });
    mock.streams.set(`${RECORDER}/${ID}`, leadTs);
    const manager = newManager();
    const started = await manager.start(broadcast({ startSec, resolution: '1080p' }));
    const dir = join(hls, started.sessionId);
    const playlist = await waitForEnd(dir);
    const segments = [...playlist.matchAll(/^(seg_\d+\.m4s)$/gm)].map((m) => m[1] ?? '');
    const joined = join(base, `joined-${startSec}.mp4`);
    await writeFile(
      joined,
      Buffer.concat([
        await readFile(join(dir, 'init.mp4')),
        ...(await Promise.all(segments.map((name) => readFile(join(dir, name))))),
      ]),
    );
    const source = grayFrames(leadPath, true);
    const zero = source[0]?.t ?? 0;
    const output = grayFrames(joined, false);
    const shown = output.reduce((best, frame) =>
      Math.abs(frame.t - atSec) < Math.abs(best.t - atSec) ? frame : best,
    );
    const match = source.reduce(
      (best, frame) => {
        const error = mse(shown.px, frame.px);
        return error < best.error ? { error, t: frame.t - zero } : best;
      },
      { error: Number.POSITIVE_INFINITY, t: 0 },
    );
    return match.t - (started.originSec + shown.t);
  }

  it('頭から：出力の0秒は最初の映像（位置の表示とCMの区間の秒が、映像の時間軸に揃う）', async () => {
    expect(Math.abs(await offsetOf(0, 3))).toBeLessThan(0.04);
  }, 90_000);

  it('途中から：出力の0秒はoriginSec（始める位置の最初の映像）', async () => {
    expect(Math.abs(await offsetOf(14, 3))).toBeLessThan(0.04);
  }, 90_000);
});
