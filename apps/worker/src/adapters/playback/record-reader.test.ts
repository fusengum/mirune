import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMirakcClient } from '@mirune/shared/mirakc';
import type { MirakcTimeshiftRecord } from '@mirune/shared/mirakc';
import { MockMirakc } from '../../testing/mock-mirakc';
import { syntheticTs } from '../../testing/ts-time-fixture';
import { feed } from './feeder';
import {
  RecordGone,
  createGrowingFileReader,
  createRecordReader,
  createStoredRecordReader,
} from './record-reader';
import { locateRecord } from './ring';

const RECORDER = 'ch_1';
const ID = 1_794_000_000;
const START = ID * 1000;
const PPS = 100;
const BYTES_PER_SEC = PPS * 188;

const mock = new MockMirakc();
let baseUrl: string;
let dir: string;
let signal: AbortController;

beforeAll(async () => {
  baseUrl = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});
beforeEach(async () => {
  mock.reset();
  dir = await mkdtemp(join(tmpdir(), 'mirune-reader-'));
  signal = new AbortController();
});
afterEach(async () => {
  signal.abort();
  await rm(dir, { recursive: true, force: true });
});

const client = () => createMirakcClient({ baseUrl });

function record(over: Partial<MirakcTimeshiftRecord>): MirakcTimeshiftRecord {
  return {
    id: ID,
    program: { id: 1, eventId: 1, serviceId: 1, networkId: 1, startAt: START, duration: 1_800_000 },
    startTime: START,
    duration: 0,
    size: 0,
    recording: false,
    ...over,
  };
}

function setup(data: Buffer, over: Partial<MirakcTimeshiftRecord>): void {
  mock.addRecorder({
    name: RECORDER,
    serviceId: 1,
    networkId: 1,
    mirakcServiceId: 100001,
    records: [record(over)],
  });
  mock.streams.set(`${RECORDER}/${ID}`, data);
}

const collect = async (stream: AsyncIterable<unknown>): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
};

describe('APIで読む（Rangeの開始のみ）', () => {
  const data = syntheticTs({ seconds: 20, startMs: START });

  beforeEach(() => {
    setup(data, { duration: 20_000, size: data.length });
  });

  it('終わった記録：先頭から最後まで、同じバイトを読める', async () => {
    const reader = await createRecordReader({
      client: client(),
      recorder: RECORDER,
      recordId: ID,
      ring: null,
    });
    expect(reader.kind).toBe('api');
    expect(reader.head).toMatchObject({
      sizeBytes: data.length,
      durationSec: 20,
      recording: false,
    });
    const got = await collect(await reader.open(0, data.length, signal.signal));
    expect(got.equals(data)).toBe(true);
  });

  it('途中の位置はRangeの開始バイトで読み、終端で打ち切る', async () => {
    const reader = await createRecordReader({
      client: client(),
      recorder: RECORDER,
      recordId: ID,
      ring: null,
    });
    const from = 10 * BYTES_PER_SEC;
    const got = await collect(await reader.open(from, from + 3 * BYTES_PER_SEC, signal.signal));
    expect(got.equals(data.subarray(from, from + 3 * BYTES_PER_SEC))).toBe(true);
    expect(mock.streamRanges.at(-1)).toBe(`bytes=${from}-`);
  });

  it('peekは小さな範囲だけ読み、接続を閉じる', async () => {
    const reader = await createRecordReader({
      client: client(),
      recorder: RECORDER,
      recordId: ID,
      ring: null,
    });
    const got = await reader.peek(5 * BYTES_PER_SEC, 4000, signal.signal);
    expect(got.length).toBe(4000);
    expect(got.equals(data.subarray(5 * BYTES_PER_SEC, 5 * BYTES_PER_SEC + 4000))).toBe(true);
  });

  it('記録がなければRecordGone', async () => {
    await expect(
      createRecordReader({ client: client(), recorder: RECORDER, recordId: 42, ring: null }),
    ).rejects.toBeInstanceOf(RecordGone);
  });

  it('録画中：sizeが伸びるごとに読める範囲が増え、遅れ（生放送より何秒前か）を返す', async () => {
    const live = mock.recorders.get(RECORDER)?.records[0];
    if (live === undefined) throw new Error('記録がない');
    Object.assign(live, { recording: true, size: 8 * BYTES_PER_SEC, duration: 8000 });
    const reader = await createRecordReader({
      client: client(),
      recorder: RECORDER,
      recordId: ID,
      ring: null,
      now: () => START + 50_000,
    });
    // 実時間で50秒たったが、APIは8秒分しか進んでいない：遅れ42秒
    expect(await reader.snapshot()).toMatchObject({
      readableBytes: 8 * BYTES_PER_SEC,
      readableSec: 8,
      recording: true,
      delaySec: 42,
    });
    live.size = 13 * BYTES_PER_SEC;
    live.duration = 13_000;
    expect((await reader.snapshot()).readableBytes).toBe(13 * BYTES_PER_SEC);
  });
});

describe('feeder（録画中の記録を追いかけて流す）', () => {
  it('読める範囲が伸びるのを待ちながら続きを流し、記録が終われば標準入力を閉じる', async () => {
    const data = syntheticTs({ seconds: 20, startMs: START });
    setup(data, { recording: true, duration: 5000, size: 5 * BYTES_PER_SEC });
    const live = mock.recorders.get(RECORDER)?.records[0];
    if (live === undefined) throw new Error('記録がない');
    const reader = await createRecordReader({
      client: client(),
      recorder: RECORDER,
      recordId: ID,
      ring: null,
    });

    const sink = new PassThrough();
    const received = collect(sink);
    const done = feed({ reader, startRel: 0, stdin: sink, signal: signal.signal, pollMs: 10 });

    // 伸ばすのは、読み手が今の範囲を要求してから。決まった時間で待つと、混んだCIでは2回分の伸びを1回で読む
    await vi.waitFor(() => {
      expect(mock.streamRanges).toHaveLength(1);
    });
    live.size = 12 * BYTES_PER_SEC;
    live.duration = 12_000;
    await vi.waitFor(() => {
      expect(mock.streamRanges).toHaveLength(2);
    });
    live.size = data.length;
    live.duration = 20_000;
    live.recording = false;

    const result = await done;
    expect(result.endedAtRel).toBe(data.length);
    expect((await received).equals(data)).toBe(true);
    // 続きは、読み終えた位置からRangeで読んでいる
    expect(mock.streamRanges).toEqual([
      'bytes=0-',
      `bytes=${5 * BYTES_PER_SEC}-`,
      `bytes=${12 * BYTES_PER_SEC}-`,
    ]);
  });

  it('途中の位置から始められる', async () => {
    const data = syntheticTs({ seconds: 20, startMs: START });
    setup(data, { duration: 20_000, size: data.length });
    const reader = await createRecordReader({
      client: client(),
      recorder: RECORDER,
      recordId: ID,
      ring: null,
    });
    const sink = new PassThrough();
    const received = collect(sink);
    const from = 7 * BYTES_PER_SEC;
    await feed({ reader, startRel: from, stdin: sink, signal: signal.signal, pollMs: 10 });
    expect((await received).equals(data.subarray(from))).toBe(true);
  });

  it('置き換えの関数（音声の先行分を除くなど）を通し、写し（onData）も置き換えたあとのものにする', async () => {
    const data = syntheticTs({ seconds: 20, startMs: START });
    setup(data, { recording: true, duration: 5000, size: 5 * BYTES_PER_SEC });
    const live = mock.recorders.get(RECORDER)?.records[0];
    if (live === undefined) throw new Error('記録がない');
    const reader = await createRecordReader({
      client: client(),
      recorder: RECORDER,
      recordId: ID,
      ring: null,
    });
    const sink = new PassThrough();
    const received = collect(sink);
    const copies: Buffer[] = [];
    let seen = 0;
    const done = feed({
      reader,
      startRel: 0,
      stdin: sink,
      signal: signal.signal,
      pollMs: 10,
      // 状態を持つ置き換え：全体の頭の1000バイトだけ0にする（伸びた分も同じ関数に続けて渡る）
      transform: (chunk) => {
        const out = Buffer.from(chunk);
        for (let i = 0; i < out.length && seen + i < 1000; i += 1) out[i] = 0;
        seen += chunk.length;
        return out;
      },
      onData: (chunk) => copies.push(chunk),
    });
    await new Promise((r) => setTimeout(r, 80));
    live.size = data.length;
    live.duration = 20_000;
    live.recording = false;
    await done;
    const expected = Buffer.from(data);
    expected.fill(0, 0, 1000);
    expect((await received).equals(expected)).toBe(true);
    expect(Buffer.concat(copies).equals(expected)).toBe(true);
  });

  it('最初のデータが読めたときに1度だけ知らせる（開始の内訳の計測用）', async () => {
    const data = syntheticTs({ seconds: 10, startMs: START });
    setup(data, { duration: 10_000, size: data.length });
    const reader = await createRecordReader({
      client: client(),
      recorder: RECORDER,
      recordId: ID,
      ring: null,
    });
    const sink = new PassThrough();
    void collect(sink);
    let calls = 0;
    await feed({
      reader,
      startRel: 0,
      stdin: sink,
      signal: signal.signal,
      pollMs: 10,
      onFirstChunk: () => {
        calls += 1;
      },
    });
    expect(calls).toBe(1);
  });

  it('止められたら、標準入力を閉じて戻る（エラーにしない）', async () => {
    const data = syntheticTs({ seconds: 20, startMs: START });
    setup(data, { recording: true, duration: 5000, size: 5 * BYTES_PER_SEC });
    const reader = await createRecordReader({
      client: client(),
      recorder: RECORDER,
      recordId: ID,
      ring: null,
    });
    const sink = new PassThrough();
    void collect(sink);
    const errors: unknown[] = [];
    const done = feed({
      reader,
      startRel: 0,
      stdin: sink,
      signal: signal.signal,
      pollMs: 10,
      onError: (e) => errors.push(e),
    });
    await new Promise((r) => setTimeout(r, 50));
    signal.abort();
    await done;
    expect(errors).toEqual([]);
  });
});

describe('リングを直接読む', () => {
  const FRESH_SEC = 40;

  async function ringSetup(over: Partial<MirakcTimeshiftRecord>) {
    const fresh = syntheticTs({ seconds: FRESH_SEC, startMs: START });
    const stale = syntheticTs({ seconds: 60, startMs: START - 2 * 86_400_000 });
    const tsFile = join(dir, 'ring.ts');
    const dataFile = join(dir, 'ring.json');
    // 記録の先頭はファイルの途中。先の領域に前の周回のデータが残っている
    const pad = Buffer.alloc(188 * 300);
    await writeFile(tsFile, Buffer.concat([pad, fresh, stale]));
    await writeFile(
      dataFile,
      JSON.stringify({
        chunk_size: 1,
        max_chunks: 1,
        records: { [String(ID)]: { start: { timestamp: START, pos: pad.length } } },
        points: [],
      }),
    );
    setup(fresh, over);
    const ring = await locateRecord({ tsFile, dataFile, recordId: ID });
    if (ring === null) throw new Error('リングの場所が決まらない');
    return { fresh, ring };
  }

  it('終わった記録：リングのバイトがAPIの記録と一致する', async () => {
    const { fresh, ring } = await ringSetup({
      duration: FRESH_SEC * 1000,
      size: fresh0(FRESH_SEC),
    });
    const reader = await createRecordReader({
      client: client(),
      recorder: RECORDER,
      recordId: ID,
      ring,
    });
    expect(reader.kind).toBe('ring');
    const got = await collect(await reader.open(0, fresh.length, signal.signal));
    expect(got.equals(fresh)).toBe(true);
    expect((await reader.snapshot()).recording).toBe(false);
  });

  it('録画中：APIのsizeより先の「いま書かれた分」まで、TOTの時刻で見つける', async () => {
    const { ring } = await ringSetup({
      recording: true,
      duration: 10_000,
      size: 10 * BYTES_PER_SEC,
    });
    const reader = await createRecordReader({
      client: client(),
      recorder: RECORDER,
      recordId: ID,
      ring,
      // 実時間は38秒。最後の新しいTOTは35秒
      now: () => START + 38_000,
    });
    const shot = await reader.snapshot();
    expect(shot.readableBytes).toBe(35 * BYTES_PER_SEC);
    expect(shot.readableSec).toBe(35);
    expect(shot.recording).toBe(true);
    // 遅れは3秒（API経由なら28秒）
    expect(shot.delaySec).toBe(3);
  });

  it('リングが読めない周期はAPIのsizeで続ける', async () => {
    const { ring } = await ringSetup({
      recording: true,
      duration: 10_000,
      size: 10 * BYTES_PER_SEC,
    });
    await rm(ring.tsFile);
    const reader = await createRecordReader({
      client: client(),
      recorder: RECORDER,
      recordId: ID,
      ring,
    });
    expect((await reader.snapshot()).readableBytes).toBe(10 * BYTES_PER_SEC);
  });
});

const fresh0 = (seconds: number): number => seconds * BYTES_PER_SEC;

describe('mirakcがもう知らない記録（コピーと、全録から外した局のリング）', () => {
  const data = syntheticTs({ seconds: 20, startMs: START });

  it('コピー（ファイル全体が1つの記録）：大きさと長さは渡した値で、全体を読める。録画中ではない', async () => {
    const tsFile = join(dir, 'copy.ts');
    await writeFile(tsFile, data);
    const reader = createStoredRecordReader({
      location: { tsFile, startPos: 0, fileSize: data.length },
      sizeBytes: data.length,
      durationSec: 20,
      kind: 'file',
    });
    expect(reader.kind).toBe('file');
    expect(reader.head).toMatchObject({
      sizeBytes: data.length,
      durationSec: 20,
      recording: false,
    });
    expect(await reader.snapshot()).toEqual({
      readableBytes: data.length,
      readableSec: 20,
      recording: false,
      delaySec: null,
    });
    const got = await collect(await reader.open(0, data.length, signal.signal));
    expect(got.equals(data)).toBe(true);
    // 範囲外は大きさで切る
    const tail = await collect(
      await reader.open(data.length - 188, data.length + 5000, signal.signal),
    );
    expect(tail.length).toBe(188);
    const peek = await reader.peek(188 * 10, 188 * 4, signal.signal);
    expect(peek.equals(data.subarray(188 * 10, 188 * 14))).toBe(true);
    expect((await reader.peek(data.length - 100, 4096, signal.signal)).length).toBe(100);
  });

  it('全録から外した局のリング（折り返しをまたぐ記録）：記録の頭から順に読める。mirakcのAPIは使わない', async () => {
    const split = Math.floor(data.length / 188 / 2) * 188;
    const pad = Buffer.alloc(188 * 50);
    // [後半][空き][前半]。記録の先頭は「前半」の位置で、ファイルの終わりで0に折り返す
    const file = Buffer.concat([data.subarray(split), pad, data.subarray(0, split)]);
    const tsFile = join(dir, 'orphan.ts');
    const dataFile = join(dir, 'orphan.json');
    await writeFile(tsFile, file);
    await writeFile(
      dataFile,
      JSON.stringify({
        records: {
          [String(ID)]: { start: { timestamp: START, pos: data.length - split + pad.length } },
        },
      }),
    );
    const location = await locateRecord({ tsFile, dataFile, recordId: ID });
    if (location === null) throw new Error('リングの場所が決まらない');
    const reader = createStoredRecordReader({
      location,
      sizeBytes: data.length,
      durationSec: 20,
      kind: 'ring',
    });
    expect(reader.kind).toBe('ring');
    const got = await collect(await reader.open(0, data.length, signal.signal));
    expect(got.equals(data)).toBe(true);
    expect(mock.streamRequests).toBe(0);
  });
});

describe('伸びていくファイルの読み手', () => {
  const data = syntheticTs({ seconds: 30, startMs: START });
  const MARGIN = 188 * 100; // 1秒分

  it('頭の映像が読めない（空のファイル）間はRecordGone', async () => {
    const file = join(dir, 'g.ts');
    await writeFile(file, Buffer.alloc(0));
    await expect(createGrowingFileReader({ path: file })).rejects.toBeInstanceOf(RecordGone);
    await expect(createGrowingFileReader({ path: join(dir, 'none.ts') })).rejects.toBeInstanceOf(
      RecordGone,
    );
  });

  it('読める範囲は余白を引いて188の倍数で伸び、書きかけのパケットは読まない', async () => {
    const file = join(dir, 'g.ts');
    let t = 1_000_000;
    await writeFile(file, data.subarray(0, 188 * 1000 + 50)); // 10秒 + 書きかけ
    const reader = await createGrowingFileReader({
      path: file,
      marginBytes: MARGIN,
      now: () => t,
    });
    const a = await reader.snapshot();
    expect(a.recording).toBe(true);
    expect(a.readableBytes % 188).toBe(0);
    expect(a.readableBytes).toBeLessThanOrEqual(188 * 1000 + 50 - MARGIN);
    expect(a.readableSec).toBeGreaterThan(7);
    expect(a.readableSec).toBeLessThan(10);
    t += 1000;
    await appendFile(file, data.subarray(188 * 1000 + 50, 188 * 2000));
    const b = await reader.snapshot();
    expect(b.readableBytes).toBeGreaterThan(a.readableBytes);
    expect(b.readableBytes % 188).toBe(0);
    expect(b.readableSec).toBeGreaterThan(a.readableSec);
    const read = await collect(await reader.open(0, b.readableBytes, signal.signal));
    expect(read.equals(data.subarray(0, b.readableBytes))).toBe(true);
  });

  it('大きさが15秒伸びなければ録画の終わり。読める範囲はファイルの全体になる', async () => {
    const file = join(dir, 'g.ts');
    let t = 1_000_000;
    await writeFile(file, data.subarray(0, 188 * 1000));
    const reader = await createGrowingFileReader({ path: file, marginBytes: MARGIN, now: () => t });
    expect((await reader.snapshot()).recording).toBe(true);
    t += 14_000;
    expect((await reader.snapshot()).recording).toBe(true);
    t += 1000;
    const done = await reader.snapshot();
    expect(done.recording).toBe(false);
    expect(done.readableBytes).toBe(188 * 1000);
    expect(done.delaySec).toBeNull();
    t += 60_000;
    await appendFile(file, data.subarray(188 * 1000, 188 * 1100));
    expect((await reader.snapshot()).readableBytes).toBe(188 * 1000); // 終わりは戻さない
  });

  it('feedが、伸びる間は追いかけ、終わりで閉じる', async () => {
    const file = join(dir, 'g.ts');
    await writeFile(file, data.subarray(0, 188 * 1000));
    const reader = await createGrowingFileReader({
      path: file,
      marginBytes: MARGIN,
      idleMs: 300,
    });
    const sink = new PassThrough();
    const got = collect(sink);
    const fed = feed({ reader, startRel: 0, stdin: sink, signal: signal.signal, pollMs: 50 });
    await new Promise((r) => setTimeout(r, 100));
    await appendFile(file, data.subarray(188 * 1000, 188 * 1500));
    const { endedAtRel } = await fed;
    expect(endedAtRel).toBe(188 * 1500);
    expect((await got).equals(data.subarray(0, 188 * 1500))).toBe(true);
  });
});
