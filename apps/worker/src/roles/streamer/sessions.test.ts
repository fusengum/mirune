import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StartSessionRequest } from '@mirune/shared/playback';
import { isHeavyRequest } from './starter';
import {
  FALLBACK_MASTER,
  type HlsProcess,
  type SessionStarter,
  SessionManager,
  StreamerFailure,
} from './sessions';

const PLAYLIST = '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:6.0,\nseg_00000.m4s\n';
const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="hvc1,mp4a.40.2"\nindex.m3u8\n';

let base: string;
let archive: string;
let hls: string;
let media: string;
let now = 1_000_000;

/** 変換済みの番組の依頼（解像度は元のまま、先頭から） */
const req = (
  mediaId: number,
  over: Partial<Extract<StartSessionRequest, { source: 'converted' }>> = {},
): StartSessionRequest => ({
  source: 'converted',
  mediaId,
  path: media,
  resolution: '1080p',
  sourceHeight: 1080,
  startSec: 0,
  codecs: ['hevc', 'h264'],
  ...over,
});

interface FakeBehavior {
  /** 作る前に終わる（失敗） */
  failWith?: string;
  /** 何も作らず、終わりもしない */
  hang?: boolean;
  /** マスターのプレイリストを書かない */
  noMaster?: boolean;
  /** マスターのプレイリストの中身（なければ変種の行つき） */
  master?: string;
  /** 映像を変換するセッションとして返す */
  transcoding?: boolean;
}

function makeStarter(behavior: FakeBehavior = {}) {
  const started: {
    request: StartSessionRequest;
    outDir: string;
    stopped: boolean;
    /** プロセスが（書き終えて）自分で終わる */
    finish: () => void;
    /** プロセスが途中で失敗して終わる */
    fail: (message: string) => void;
  }[] = [];
  const starter: SessionStarter = ({ request, outDir }) => {
    let resolveDone: (r: { ok: boolean; message: string }) => void = () => undefined;
    const done = new Promise<{ ok: boolean; message: string }>((resolve) => {
      resolveDone = resolve;
    });
    const record = {
      request,
      outDir,
      stopped: false,
      finish: () => {
        resolveDone({ ok: true, message: '' });
      },
      fail: (message: string) => {
        resolveDone({ ok: false, message });
      },
    };
    started.push(record);
    const process: HlsProcess = {
      done,
      stop: () => {
        record.stopped = true;
        resolveDone({ ok: true, message: '' });
      },
    };
    if (behavior.failWith !== undefined) {
      resolveDone({ ok: false, message: behavior.failWith });
    } else if (behavior.hang !== true) {
      void Promise.all([
        writeFile(join(outDir, 'init.mp4'), 'init'),
        writeFile(join(outDir, 'seg_00000.m4s'), 'seg'),
        ...(behavior.noMaster === true
          ? []
          : [writeFile(join(outDir, 'master.m3u8'), behavior.master ?? MASTER)]),
        writeFile(join(outDir, 'index.m3u8'), PLAYLIST),
      ]);
    }
    return Promise.resolve({
      process,
      ...(behavior.transcoding === undefined ? {} : { transcoding: behavior.transcoding }),
      initial: {
        originSec: request.startSec,
        readableSec: null,
        recording: false,
        delaySec: null,
        reader: 'file',
        codec: 'hevc',
      },
      poll: () =>
        Promise.resolve({
          originSec: request.startSec,
          readableSec: 123,
          recording: true,
          delaySec: 4,
          reader: 'ring',
          codec: 'h264',
        }),
    });
  };
  return { starter, started };
}

function manager(
  starter: SessionStarter,
  over: Partial<{
    maxSessions: number;
    readyTimeoutMs: number;
    onTranscodingChange: (count: number) => void;
    onProcessFailed: (message: string) => void;
  }> = {},
) {
  let n = 0;
  return new SessionManager({
    hlsDir: hls,
    maxSessions: over.maxSessions ?? 2,
    idleMs: 60_000,
    isHeavy: isHeavyRequest,
    start: starter,
    log: pino({ level: 'silent' }),
    ...(over.onTranscodingChange === undefined
      ? {}
      : { onTranscodingChange: over.onTranscodingChange }),
    ...(over.onProcessFailed === undefined ? {} : { onProcessFailed: over.onProcessFailed }),
    now: () => now,
    pollMs: 5,
    readyTimeoutMs: over.readyTimeoutMs ?? 2_000,
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
  });
}

beforeEach(async () => {
  base = realpathSync(await mkdtemp(join(tmpdir(), 'mirune-streamer-')));
  archive = join(base, 'archive');
  hls = join(base, 'hls');
  media = join(archive, 'server1', 'a.ts');
  await mkdir(join(archive, 'server1'), { recursive: true });
  await mkdir(hls);
  await writeFile(media, 'ts');
  now = 1_000_000;
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const failureCode = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    return error instanceof StreamerFailure ? error.code : 'other';
  }
};

describe('SessionManager.start', () => {
  it('最初の断片ができたらセッションIDを返す。starterには依頼とセッションのディレクトリを渡す', async () => {
    const { starter, started } = makeStarter();
    const m = manager(starter);
    const { sessionId } = await m.start(req(7));
    expect(sessionId).toBe('00000000-0000-4000-8000-000000000001');
    expect(m.size).toBe(1);
    expect(started).toMatchObject([
      { request: req(7), outDir: join(hls, sessionId), stopped: false },
    ]);
  });

  it('依頼の内容をそのままstarterに渡す（途中の位置と解像度を含む）', async () => {
    const { starter, started } = makeStarter();
    const m = manager(starter);
    const result = await m.start(req(8, { startSec: 90, resolution: '720p' }));
    expect(result).toMatchObject({ originSec: 90, reader: 'file', recording: false });
    expect(started[0]?.request).toMatchObject({ startSec: 90, resolution: '720p' });
  });

  it('replacesは先に終えてから始める：上限1でも切り替えられ、古いセッションは消える', async () => {
    const { starter, started } = makeStarter();
    const m = manager(starter, { maxSessions: 1 });
    const first = await m.start(req(1));
    const second = await m.start(req(1, { startSec: 30, replaces: first.sessionId }));
    expect(second.sessionId).not.toBe(first.sessionId);
    expect(m.has(first.sessionId)).toBe(false);
    expect(m.size).toBe(1);
    expect(started[0]?.stopped).toBe(true);
    expect(existsSync(join(hls, first.sessionId))).toBe(false);
  });

  it('知らないセッションをreplacesに指しても、普通に始まる', async () => {
    const m = manager(makeStarter().starter, { maxSessions: 1 });
    await expect(
      m.start(req(1, { replaces: '00000000-0000-4000-8000-0000000000ff' })),
    ).resolves.toBeDefined();
  });

  it('変換済みの低い解像度は1本ずつ：2本目はtranscode_busy。元の解像度は数えない', async () => {
    const m = manager(makeStarter().starter, { maxSessions: 3 });
    const heavy = await m.start(req(1, { resolution: '720p' }));
    expect(await failureCode(m.start(req(2, { resolution: '480p' })))).toBe('transcode_busy');
    expect(m.size).toBe(1);
    await expect(m.start(req(3))).resolves.toBeDefined();
    await m.end(heavy.sessionId);
    await expect(m.start(req(4, { resolution: '480p' }))).resolves.toBeDefined();
  });

  it('低い解像度どうしの切り替えは、先に終えるのでtranscode_busyにならない', async () => {
    const m = manager(makeStarter().starter, { maxSessions: 2 });
    const first = await m.start(req(1, { resolution: '720p' }));
    await expect(
      m.start(req(1, { resolution: '480p', startSec: 60, replaces: first.sessionId })),
    ).resolves.toBeDefined();
  });

  it('infoはstarterのいまの状態を返し、知らないセッションはnull', async () => {
    const m = manager(makeStarter().starter);
    const { sessionId } = await m.start(req(1));
    expect(await m.info(sessionId)).toMatchObject({ recording: true, delaySec: 4, reader: 'ring' });
    expect(await m.info('00000000-0000-4000-8000-0000000000ff')).toBeNull();
  });

  it('最初の断片のあとで、音声の形式の変化で止まったら、infoにaudioFormatFailedを載せる', async () => {
    const { starter, started } = makeStarter();
    const m = manager(starter);
    const a = await m.start(req(1));
    const b = await m.start(req(2));
    expect(await m.info(a.sessionId)).not.toHaveProperty('audioFormatFailed');
    started[0]?.fail('[af#0:1 @ 0x5590] Error reinitializing filters!\nError while filtering');
    started[1]?.fail('cu->cuInit(0) failed -> CUDA_ERROR_NO_DEVICE');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(await m.info(a.sessionId)).toMatchObject({ audioFormatFailed: true, reader: 'ring' });
    expect(await m.info(b.sessionId)).not.toHaveProperty('audioFormatFailed');
  });

  it('上限に達していればtoo_many_sessions。1つ終えれば入れる', async () => {
    const m = manager(makeStarter().starter, { maxSessions: 2 });
    const first = await m.start(req(1));
    await m.start(req(2));
    expect(await failureCode(m.start(req(3)))).toBe('too_many_sessions');
    await m.end(first.sessionId);
    await expect(m.start(req(3))).resolves.toBeDefined();
  });

  it('同時に来た依頼でも上限を超えない', async () => {
    const m = manager(makeStarter().starter, { maxSessions: 1 });
    const results = await Promise.allSettled([m.start(req(1)), m.start(req(2)), m.start(req(3))]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(m.size).toBe(1);
  });

  it('ffmpegが先に失敗したらstart_failedで、ディレクトリを消す', async () => {
    const m = manager(makeStarter({ failWith: 'Invalid data' }).starter);
    expect(await failureCode(m.start(req(1)))).toBe('start_failed');
    expect(m.size).toBe(0);
    expect(existsSync(join(hls, '00000000-0000-4000-8000-000000000001'))).toBe(false);
  });

  it('ffmpegが先に失敗したら、標準エラーの末尾を失敗の知らせに渡す（GPUを見失ったかの判定に使う）', async () => {
    const messages: string[] = [];
    const m = manager(
      makeStarter({ failWith: 'cu->cuInit(0) failed -> CUDA_ERROR_NO_DEVICE' }).starter,
      { onProcessFailed: (message) => messages.push(message) },
    );
    expect(await failureCode(m.start(req(1)))).toBe('start_failed');
    expect(messages).toEqual(['cu->cuInit(0) failed -> CUDA_ERROR_NO_DEVICE']);
  });

  it('マスターのプレイリストができるまでは引き渡さない（Safariは最初にマスターを読む）', async () => {
    const { starter, started } = makeStarter({ noMaster: true });
    let timeNow = now;
    const slow = new SessionManager({
      hlsDir: hls,
      maxSessions: 2,
      idleMs: 60_000,
      isHeavy: isHeavyRequest,
      start: starter,
      log: pino({ level: 'silent' }),
      now: () => (timeNow += 50),
      pollMs: 5,
      readyTimeoutMs: 100,
    });
    expect(await failureCode(slow.start(req(1)))).toBe('start_failed');
    expect(started[0]?.stopped).toBe(true);
  });

  it('ffmpegが変種の行を書かなかったマスター（見出しのみ）は、最小のマスターに書き直して引き渡す', async () => {
    const { starter } = makeStarter({ master: '#EXTM3U\n#EXT-X-VERSION:7\n' });
    const m = manager(starter);
    const { sessionId } = await m.start(req(1));
    const master = await readFile(join(hls, sessionId, 'master.m3u8'), 'utf8');
    expect(master).toBe(FALLBACK_MASTER);
    expect(master.split('\n')).toContain('index.m3u8');
  });

  it('断片が時間内にできなければstart_failedで、ffmpegを止める', async () => {
    const { starter, started } = makeStarter({ hang: true });
    const m = manager(starter, { readyTimeoutMs: 100 });
    let timeNow = now;
    const slow = new SessionManager({
      hlsDir: hls,
      maxSessions: 2,
      idleMs: 60_000,
      isHeavy: isHeavyRequest,
      start: starter,
      log: pino({ level: 'silent' }),
      now: () => (timeNow += 50),
      pollMs: 5,
      readyTimeoutMs: 100,
    });
    expect(await failureCode(slow.start(req(1)))).toBe('start_failed');
    expect(started[0]?.stopped).toBe(true);
    expect(slow.size).toBe(0);
    expect(m.size).toBe(0);
  });
});

describe('SessionManager.end / touch / sweep', () => {
  it('endはffmpegを止めてディレクトリを消し、何度呼んでもよい', async () => {
    const { starter, started } = makeStarter();
    const m = manager(starter);
    const { sessionId } = await m.start(req(1));
    const dir = join(hls, sessionId);
    expect(existsSync(dir)).toBe(true);
    await m.end(sessionId);
    await m.end(sessionId);
    expect(started[0]?.stopped).toBe(true);
    expect(existsSync(dir)).toBe(false);
    expect(m.size).toBe(0);
  });

  it('touchは知っているセッションだけtrue', async () => {
    const m = manager(makeStarter().starter);
    const { sessionId } = await m.start(req(1));
    expect(m.touch(sessionId)).toBe(true);
    expect(m.touch('00000000-0000-4000-8000-0000000000ff')).toBe(false);
  });

  it('sweepは放置の長さを超えたものだけ終える。touchで延びる', async () => {
    const m = manager(makeStarter().starter);
    const a = await m.start(req(1));
    const b = await m.start(req(2));
    now += 50_000;
    m.touch(b.sessionId);
    now += 20_000;
    expect(await m.sweep()).toBe(1);
    expect(m.has(a.sessionId)).toBe(false);
    expect(m.has(b.sessionId)).toBe(true);
    now += 70_000;
    expect(await m.sweep()).toBe(1);
    expect(m.size).toBe(0);
  });

  it('removeStaleはUUID名のディレクトリだけ消す', async () => {
    await mkdir(join(hls, '3f2c9a2e-8a6e-4b7e-9a58-0d6c6b7f2a11'));
    await mkdir(join(hls, 'keep-me'));
    const m = manager(makeStarter().starter);
    expect(await m.removeStale()).toBe(1);
    expect(existsSync(join(hls, 'keep-me'))).toBe(true);
    expect(existsSync(join(hls, '3f2c9a2e-8a6e-4b7e-9a58-0d6c6b7f2a11'))).toBe(false);
  });

  it('stopAllはすべて終える', async () => {
    const m = manager(makeStarter().starter);
    await m.start(req(1));
    await m.start(req(2));
    await m.stopAll();
    expect(m.size).toBe(0);
  });
});

describe('SessionManagerの変換中の数（視聴中は変換の同時数を減らす）', () => {
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

  it('映像を変換するセッションだけ数え、変わるたびに知らせる。詰め替えだけなら数えない', async () => {
    const counts: number[] = [];
    const transcode = makeStarter({ transcoding: true });
    const m = manager(transcode.starter, {
      maxSessions: 3,
      onTranscodingChange: (count) => counts.push(count),
    });
    const a = await m.start(req(1, { resolution: '720p' }));
    expect(m.transcodingCount).toBe(1);
    expect(counts).toEqual([1]);
    await m.end(a.sessionId);
    expect(m.transcodingCount).toBe(0);
    expect(counts).toEqual([1, 0]);

    const copy = makeStarter({ transcoding: false });
    const m2 = manager(copy.starter, { onTranscodingChange: (count) => counts.push(count) });
    await m2.start(req(2));
    expect(m2.transcodingCount).toBe(0);
    expect(counts).toEqual([1, 0]);
  });

  it('プロセスが書き終えて終わったら、セッションが残っていても数えない', async () => {
    const counts: number[] = [];
    const { starter, started } = makeStarter({ transcoding: true });
    const m = manager(starter, { onTranscodingChange: (count) => counts.push(count) });
    const a = await m.start(req(1, { resolution: '720p' }));
    expect(m.transcodingCount).toBe(1);
    started[0]?.finish();
    await tick();
    expect(m.has(a.sessionId)).toBe(true);
    expect(m.transcodingCount).toBe(0);
    expect(counts).toEqual([1, 0]);
    // そのあとセッションを終えても、重ねて知らせない
    await m.end(a.sessionId);
    expect(counts).toEqual([1, 0]);
  });

  it('2本のセッションの数を合わせて知らせ、始められなかったものは数えない', async () => {
    const counts: number[] = [];
    const { starter } = makeStarter({ transcoding: true });
    const m = manager(starter, {
      maxSessions: 2,
      onTranscodingChange: (count) => counts.push(count),
    });
    const a = await m.start(req(1, { resolution: '720p' }));
    await m.start(req(2, { resolution: '1080p' }));
    expect(counts).toEqual([1, 2]);
    expect(await failureCode(m.start(req(3)))).toBe('too_many_sessions');
    expect(counts).toEqual([1, 2]);
    await m.end(a.sessionId);
    expect(counts).toEqual([1, 2, 1]);
  });

  it('始めている途中で失敗したら、数を元に戻す', async () => {
    const counts: number[] = [];
    const { starter } = makeStarter({ transcoding: true, failWith: 'ffmpegが落ちた' });
    const m = manager(starter, { onTranscodingChange: (count) => counts.push(count) });
    expect(await failureCode(m.start(req(1, { resolution: '720p' })))).toBe('start_failed');
    expect(m.transcodingCount).toBe(0);
    expect(counts[counts.length - 1]).toBe(0);
  });
});
