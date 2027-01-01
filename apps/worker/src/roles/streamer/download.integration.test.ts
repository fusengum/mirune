import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { type IncomingMessage, type Server, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { downloadEtag } from '@mirune/shared/download';
import { createMirakcClient } from '@mirune/shared/mirakc';
import type { MirakcTimeshiftRecord } from '@mirune/shared/mirakc';
import { MockMirakc } from '../../testing/mock-mirakc';
import { createDownloadService } from './download';
import { createStreamerServer } from './server';
import { type SessionStarter, SessionManager } from './sessions';

/*
 * DR（放送画質）のダウンロードを、本物のHTTPの口と合成のリングで確かめる：
 * 4種類の読み手（リングの直接読み、records API、残した番組のコピー、全録から外した局のリング）で
 * 本体が元と一致する、Rangeで再開できる、同時数の上限で断る、録画中は断る。
 */

const RECORDER = 'ch_1';
const ID = 1_794_000_000;
const START = ID * 1000;
const PACKET = 188;

/** 位置iのバイトが (i * 7 + 3) % 256の本体（偶然の一致で通らないように、規則的でない並びにする） */
function body(size: number, seed = 0): Buffer {
  const out = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) out[i] = (i * 7 + 3 + seed * 31 + (i >> 8)) % 256;
  return out;
}

const mock = new MockMirakc();
let mockUrl: string;
let base: string;
let archive: string;
let ringRoot: string;
let server: Server;
let url: string;
let manager: SessionManager;

const noStart: SessionStarter = () => Promise.reject(new Error('再生は使わない'));

// リング：ts-fileは1000パケット。記録は700パケット目から500パケット（折り返しをまたぐ）
const RING_PACKETS = 1000;
const RECORD_START_PACKET = 700;
const RECORD_PACKETS = 500;
let record: Buffer;
let ringTs: string;
let ringData: string;

const dataFileText = (id: number) =>
  JSON.stringify({
    service: {},
    chunk_size: PACKET * 100,
    max_chunks: 9,
    records: {
      [String(id)]: {
        id,
        program: {},
        start: { timestamp: 1, pos: RECORD_START_PACKET * PACKET },
        end: { timestamp: 2, pos: 0 },
      },
    },
    points: [],
  });

function mirakcRecord(over: Partial<MirakcTimeshiftRecord>): MirakcTimeshiftRecord {
  return {
    id: ID,
    program: { id: 1, eventId: 1, serviceId: 1, networkId: 1, startAt: START, duration: 1_800_000 },
    startTime: START,
    duration: 1_800_000,
    size: record.length,
    recording: false,
    ...over,
  };
}

function addRecord(over: Partial<MirakcTimeshiftRecord> = {}): void {
  mock.recorders.clear();
  mock.addRecorder({
    name: RECORDER,
    serviceId: 1,
    networkId: 1,
    mirakcServiceId: 100001,
    records: [mirakcRecord(over)],
  });
  mock.streams.set(`${RECORDER}/${ID}`, record);
}

beforeAll(async () => {
  mockUrl = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});

let service: ReturnType<typeof createDownloadService>;

async function boot(maxConcurrent = 1, sliceBytes = 4 * PACKET * 10): Promise<void> {
  const log = pino({ level: 'silent' });
  service = createDownloadService({
    archiveRoot: archive,
    ringRoot,
    mirakc: createMirakcClient({ baseUrl: mockUrl }),
    maxConcurrent,
    sliceBytes,
    log,
  });
  manager = new SessionManager({
    hlsDir: join(base, 'hls'),
    maxSessions: 1,
    idleMs: 60_000,
    start: noStart,
    log,
  });
  server = createStreamerServer(manager, log, service);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(async () => {
  mock.reset();
  base = await realpath(await mkdtemp(join(tmpdir(), 'mirune-download-')));
  archive = join(base, 'archive');
  ringRoot = join(base, 'ring');
  await mkdir(join(archive, 'c'), { recursive: true });
  await mkdir(join(ringRoot, 'orphan'), { recursive: true });
  await mkdir(join(base, 'hls'));

  record = body(RECORD_PACKETS * PACKET);
  // リングのファイル：記録を700パケット目から書き、1000で折り返す。ほかは別のデータで埋める
  const ring = body(RING_PACKETS * PACKET, 9);
  for (let i = 0; i < RECORD_PACKETS; i += 1) {
    const at = ((RECORD_START_PACKET + i) % RING_PACKETS) * PACKET;
    record.copy(ring, at, i * PACKET, (i + 1) * PACKET);
  }
  ringTs = join(ringRoot, '1.ts');
  ringData = join(ringRoot, '1.json');
  await writeFile(ringTs, ring);
  await writeFile(ringData, dataFileText(ID));
  addRecord();
  await boot();
});

afterEach(async () => {
  await manager.stopAll();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(base, { recursive: true, force: true });
});

interface Reply {
  status: number;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

async function post(payload: unknown, options: { pause?: boolean } = {}): Promise<Reply> {
  const seatsBefore = service.gate.inUse;
  const reply = await send(payload, options);
  // サーバーが席を返すのは、応答を書き終えたあと。同じプロセスのクライアントには、その前に末尾が届くことがある。
  // 次の要求が席の空きを見る前に返し終わるのを待つ（途中で止めた応答は席を持ったまま。待たない）
  if (options.pause !== true) {
    const limit = Date.now() + 5_000;
    while (service.gate.inUse > seatsBefore && Date.now() < limit) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  return reply;
}

function send(payload: unknown, options: { pause?: boolean }): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      `${url}/downloads`,
      { method: 'POST', headers: { 'content-type': 'application/json' } },
      (res) => {
        if (options.pause === true) res.pause();
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(payload));
  });
}

const common = { mediaId: 5, userId: 1, method: 'GET', range: null, ifRange: null } as const;

/** ringの場所はテストごとに決まるので、呼ぶたびに作る */
const ringRequest = () =>
  ({
    ...common,
    source: 'broadcast',
    recorder: RECORDER,
    recordId: ID,
    ring: { tsFile: ringTs, dataFile: ringData },
  }) as const;
const timeshiftApi = { ...common, source: 'broadcast', recorder: RECORDER, recordId: ID } as const;

describe('4種類の読み手で、本体が元と一致する', () => {
  it('全録中：リングを直接読む（折り返しをまたぐ記録）', async () => {
    const reply = await post(ringRequest());
    expect(reply.status).toBe(200);
    expect(reply.body.equals(record)).toBe(true);
    expect(reply.headers['content-length']).toBe(String(record.length));
    expect(reply.headers['content-type']).toBe('video/mp2t');
    expect(reply.headers['accept-ranges']).toBe('bytes');
    expect(reply.headers.etag).toBe(downloadEtag(5, record.length));
    // 直接読んだので、mirakcのstreamは使っていない
    expect(mock.streamRequests).toBe(0);
  });

  it('全録中：リングを渡さない構成はrecords APIで読む', async () => {
    const reply = await post(timeshiftApi);
    expect(reply.status).toBe(200);
    expect(reply.body.equals(record)).toBe(true);
    expect(mock.streamRequests).toBeGreaterThan(0);
  });

  it('残した番組のコピー：archiveのファイル全体', async () => {
    const copy = body(300 * PACKET, 4);
    const path = join(archive, 'c', 'copy.ts');
    await writeFile(path, copy);
    const reply = await post({ ...common, source: 'broadcast_copy', path, durationSec: 60 });
    expect(reply.status).toBe(200);
    expect(reply.body.equals(copy)).toBe(true);
  });

  it('全録から外した局：orphan/ に移したリングを直接読む', async () => {
    const orphanTs = join(ringRoot, 'orphan', '100001.ts.1794000100');
    const orphanData = join(ringRoot, 'orphan', '100001.json.1794000100');
    await copyFile(ringTs, orphanTs);
    await writeFile(orphanData, dataFileText(ID));
    const reply = await post({
      ...common,
      source: 'broadcast_detached',
      recordId: ID,
      ring: { tsFile: orphanTs, dataFile: orphanData },
      sizeBytes: record.length,
      durationSec: 1800,
    });
    expect(reply.status).toBe(200);
    expect(reply.body.equals(record)).toBe(true);
  });
});

describe('Range（再開）', () => {
  it('途中から末尾まで206で返し、元の続きと一致する', async () => {
    const from = 123 * PACKET + 5;
    const reply = await post({ ...ringRequest(), range: `bytes=${from}-` });
    expect(reply.status).toBe(206);
    expect(reply.headers['content-range']).toBe(
      `bytes ${from}-${record.length - 1}/${record.length}`,
    );
    expect(reply.body.equals(record.subarray(from))).toBe(true);
  });

  it('範囲を区切った要求は、その範囲だけを返す（API経由でも）', async () => {
    const reply = await post({ ...timeshiftApi, range: 'bytes=1000-2999' });
    expect(reply.status).toBe(206);
    expect(reply.body.equals(record.subarray(1000, 3000))).toBe(true);
  });

  it('If-Rangeが合わなければ全体を返す。範囲外は416', async () => {
    const mismatch = await post({ ...ringRequest(), range: 'bytes=100-', ifRange: '"mirune-5-1"' });
    expect(mismatch.status).toBe(200);
    expect(mismatch.body.equals(record)).toBe(true);
    const match = await post({
      ...ringRequest(),
      range: 'bytes=100-',
      ifRange: downloadEtag(5, record.length),
    });
    expect(match.status).toBe(206);
    const beyond = await post({ ...ringRequest(), range: `bytes=${record.length}-` });
    expect(beyond.status).toBe(416);
    expect(beyond.headers['content-range']).toBe(`bytes */${record.length}`);
  });

  it('事前の確認（HEAD）は本体を流さず、大きさと範囲とETagをJSONで返し、席も取らない', async () => {
    const reply = await post({ ...ringRequest(), method: 'HEAD' });
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body.toString())).toEqual({
      status: 200,
      size: record.length,
      start: 0,
      end: record.length - 1,
      etag: downloadEtag(5, record.length),
    });
    expect(service.gate.inUse).toBe(0);
    const ranged = await post({ ...ringRequest(), method: 'HEAD', range: 'bytes=100-' });
    expect(JSON.parse(ranged.body.toString())).toMatchObject({ status: 206, start: 100 });
    const beyond = await post({
      ...ringRequest(),
      method: 'HEAD',
      range: `bytes=${record.length}-`,
    });
    expect(JSON.parse(beyond.body.toString())).toMatchObject({ status: 416 });
  });
});

describe('断る場合', () => {
  it('録画中の記録は409 still_recording（GETもHEADも）', async () => {
    addRecord({ recording: true });
    for (const method of ['GET', 'HEAD'] as const) {
      const reply = await post({ ...ringRequest(), method });
      expect(reply.status).toBe(409);
      expect(JSON.parse(reply.body.toString())).toMatchObject({ error: 'still_recording' });
    }
    expect(service.gate.inUse).toBe(0);
  });

  it('上書きで消えた記録は404 source_unavailable。席は戻る', async () => {
    mock.recorders.clear();
    mock.addRecorder({ name: RECORDER, serviceId: 1, networkId: 1, mirakcServiceId: 100001 });
    const reply = await post(ringRequest());
    expect(reply.status).toBe(404);
    expect(JSON.parse(reply.body.toString())).toMatchObject({ error: 'source_unavailable' });
    expect(service.gate.inUse).toBe(0);
  });

  it('置き場の外のコピーは400 invalid_path', async () => {
    const reply = await post({
      ...common,
      source: 'broadcast_copy',
      path: '/etc/hosts',
      durationSec: 10,
    });
    expect(reply.status).toBe(400);
    expect(JSON.parse(reply.body.toString())).toMatchObject({ error: 'invalid_path' });
  });

  it('依頼の形が違えば400', async () => {
    const reply = await post({ ...common, source: 'converted', path: '/a' });
    expect(reply.status).toBe(400);
  });
});

describe('同時数の上限', () => {
  it('上限1：進行中は2本目とHEADを503で断り、終わったら通る', async () => {
    // 大きなコピーを、読み手が止まったままにして席を持たせる
    const big = body(40 * 1024 * 1024, 2);
    const path = join(archive, 'c', 'big.ts');
    await writeFile(path, big);
    await boot2();
    const slow = await startSlow({ ...common, source: 'broadcast_copy', path, durationSec: 60 });

    const second = await post(ringRequest());
    expect(second.status).toBe(503);
    expect(JSON.parse(second.body.toString())).toMatchObject({ error: 'too_many_downloads' });
    const head = await post({ ...ringRequest(), method: 'HEAD' });
    expect(head.status).toBe(503);
    expect(service.gate.inUse).toBe(1);

    slow.abort();
    await waitFor(() => service.gate.inUse === 0);
    expect((await post(ringRequest())).status).toBe(200);
  });

  it('上限2なら2本まで通り、3本目を断る', async () => {
    const big = body(40 * 1024 * 1024, 3);
    const path = join(archive, 'c', 'big2.ts');
    await writeFile(path, big);
    await boot2(2);
    const copy = { ...common, source: 'broadcast_copy', path, durationSec: 60 } as const;
    const a = await startSlow(copy);
    const b = await startSlow(copy);
    expect(service.gate.inUse).toBe(2);
    expect((await post(ringRequest())).status).toBe(503);
    a.abort();
    b.abort();
    await waitFor(() => service.gate.inUse === 0);
  });

  it('途中でブラウザが切っても席が戻る', async () => {
    const big = body(40 * 1024 * 1024, 5);
    const path = join(archive, 'c', 'big3.ts');
    await writeFile(path, big);
    await boot2();
    const slow = await startSlow({ ...common, source: 'broadcast_copy', path, durationSec: 60 });
    expect(service.gate.inUse).toBe(1);
    slow.abort();
    await waitFor(() => service.gate.inUse === 0);
  });
});

/** boot() 済みのサーバーを作り直す（上限などを変える） */
async function boot2(maxConcurrent = 1): Promise<void> {
  await manager.stopAll();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await boot(maxConcurrent, 1024 * 1024);
}

/** 本体を読まずに止めたままの要求。席を持ち続ける。abort() で切る */
function startSlow(payload: unknown): Promise<{ abort: () => void }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      `${url}/downloads`,
      { method: 'POST', headers: { 'content-type': 'application/json' } },
      (res) => {
        res.pause();
        res.on('error', () => undefined);
        resolve({
          abort: () => {
            res.destroy();
            req.destroy();
          },
        });
      },
    );
    req.on('error', (error) => {
      if ((error as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(error);
    });
    req.end(JSON.stringify(payload));
  });
}

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > until) throw new Error('条件が満たされなかった');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
