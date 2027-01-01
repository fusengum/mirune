import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { syntheticTs, totPacket, videoPayloadPacket } from '../../testing/ts-time-fixture';
import {
  type RingLocation,
  locateRecord,
  parseRecordStart,
  readRing,
  ringPosition,
  ringSpans,
  scanFreshEnd,
  streamRing,
} from './ring';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mirune-ring-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const dataFile = (records: Record<string, number>) =>
  JSON.stringify({
    service: {},
    chunk_size: 188 * 100,
    max_chunks: 9,
    records: Object.fromEntries(
      Object.entries(records).map(([id, pos]) => [
        id,
        {
          id: Number(id),
          program: {},
          start: { timestamp: 1, pos },
          end: { timestamp: 2, pos: 0 },
        },
      ]),
    ),
    points: [],
  });

describe('折り返しの計算', () => {
  it('記録の頭からNバイト目は (start.pos + N) % ファイルの大きさ', () => {
    expect(ringPosition(1000, 0, 5000)).toBe(1000);
    expect(ringPosition(1000, 3999, 5000)).toBe(4999);
    expect(ringPosition(1000, 4000, 5000)).toBe(0);
    expect(ringPosition(4800, 500, 5000)).toBe(300);
  });

  it('区間が折り返しをまたぐときは2つに分ける', () => {
    expect(ringSpans(1000, 0, 500, 5000)).toEqual([{ pos: 1000, length: 500 }]);
    expect(ringSpans(4800, 100, 400, 5000)).toEqual([
      { pos: 4900, length: 100 },
      { pos: 0, length: 300 },
    ]);
    // 終端ぴったりで終わる区間は1つ
    expect(ringSpans(4000, 0, 1000, 5000)).toEqual([{ pos: 4000, length: 1000 }]);
  });
});

describe('parseRecordStart / locateRecord', () => {
  it('data-fileから記録の先頭の位置を取る。ない記録はnull、形が違えば例外', () => {
    const text = dataFile({ '1794042000': 188 * 7 });
    expect(parseRecordStart(text, 1794042000)).toBe(188 * 7);
    expect(parseRecordStart(text, 1)).toBeNull();
    expect(() => parseRecordStart('{"x":1}', 1)).toThrow();
  });

  it('場所はts-fileの大きさと合わせて決める。読めない・範囲外はnull', async () => {
    const ts = join(dir, 'a.ts');
    const data = join(dir, 'a.json');
    await writeFile(ts, Buffer.alloc(188 * 1000));
    await writeFile(data, dataFile({ '10': 188 * 5, '11': 188 * 5000 }));
    await expect(locateRecord({ tsFile: ts, dataFile: data, recordId: 10 })).resolves.toEqual({
      tsFile: ts,
      startPos: 188 * 5,
      fileSize: 188 * 1000,
    });
    await expect(locateRecord({ tsFile: ts, dataFile: data, recordId: 11 })).resolves.toBeNull();
    await expect(locateRecord({ tsFile: ts, dataFile: data, recordId: 12 })).resolves.toBeNull();
    await expect(
      locateRecord({ tsFile: join(dir, 'none.ts'), dataFile: data, recordId: 10 }),
    ).resolves.toBeNull();
    await writeFile(data, '{broken');
    await expect(locateRecord({ tsFile: ts, dataFile: data, recordId: 10 })).resolves.toBeNull();
  });
});

/** 位置iのパケットにiを入れたリング（折り返しの読みを確かめる） */
async function numberedRing(packets: number): Promise<{ location: RingLocation; data: Buffer }> {
  const data = Buffer.alloc(packets * 188);
  for (let i = 0; i < packets; i += 1) {
    data[i * 188] = 0x47;
    data.writeUInt32BE(i, i * 188 + 4);
  }
  const tsFile = join(dir, 'ring.ts');
  await writeFile(tsFile, data);
  return { location: { tsFile, startPos: 188 * 8, fileSize: packets * 188 }, data };
}

const packetIds = (buf: Buffer): number[] =>
  Array.from({ length: buf.length / 188 }, (_, i) => buf.readUInt32BE(i * 188 + 4));

describe('readRing / streamRing（折り返しを含む）', () => {
  it('折り返しをまたぐ区間を、順につなげて読む', async () => {
    const { location } = await numberedRing(10);
    // 記録は8番目のパケットから始まり、9 → 0 → 1と続く
    expect(packetIds(await readRing(location, 0, 188 * 5))).toEqual([8, 9, 0, 1, 2]);
    expect(packetIds(await readRing(location, 188 * 3, 188 * 2))).toEqual([1, 2]);
  });

  it('記録の頭からの位置で、続きを流せる', async () => {
    const { location } = await numberedRing(10);
    const chunks: Buffer[] = [];
    for await (const chunk of streamRing(location, 188, 188 * 4) as AsyncIterable<Buffer>) {
      chunks.push(chunk);
    }
    expect(packetIds(Buffer.concat(chunks))).toEqual([9, 0, 1]);
  });

  it('大きなファイルでも、読み手が止めれば閉じる', async () => {
    const { location } = await numberedRing(5000);
    const stream = streamRing(location, 0, 188 * 4000);
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      expect(chunk.length).toBeGreaterThan(0);
      break;
    }
    expect(stream.destroyed).toBe(true);
  });
});

describe('scanFreshEnd（書き込みの境をTOTの時刻で見分ける）', () => {
  const START = Date.UTC(2026, 10, 7, 0, 0, 0);

  /** 新しいデータ（40秒分）の先に、前の周回の古いデータが続くリング */
  async function ringWithStaleTail(): Promise<{ location: RingLocation; freshBytes: number }> {
    const fresh = syntheticTs({ seconds: 40, startMs: START });
    const stale = syntheticTs({ seconds: 60, startMs: START - 2 * 86_400_000 });
    const tsFile = join(dir, 'stale.ts');
    await writeFile(tsFile, Buffer.concat([fresh, stale]));
    return {
      location: { tsFile, startPos: 0, fileSize: fresh.length + stale.length },
      freshBytes: fresh.length,
    };
  }

  const reader = (location: RingLocation) => (rel: number, length: number) =>
    readRing(location, rel, length);

  it('古い周回のデータとの境で止まり、最後の新しいTOTまでを返す', async () => {
    const { location, freshBytes } = await ringWithStaleTail();
    const found = await scanFreshEnd(reader(location), {
      fromRel: 0,
      notBeforeMs: START,
      lastTotMs: null,
      maxAheadBytes: 100 * 1024 * 1024,
    });
    // 新しいTOTは0, 5, ..., 35秒。最後は35秒の位置
    expect(found.endRel).toBe(35 * 100 * 188);
    expect(found.endRel).toBeLessThan(freshBytes);
    expect(found.lastTotMs).toBe(START + 35_000);
  });

  it('途中から続きを調べられる（前回の位置と時刻を引き継ぐ）', async () => {
    const { location } = await ringWithStaleTail();
    const found = await scanFreshEnd(reader(location), {
      fromRel: 20 * 100 * 188,
      notBeforeMs: START,
      lastTotMs: START + 20_000,
      maxAheadBytes: 100 * 1024 * 1024,
    });
    expect(found.endRel).toBe(35 * 100 * 188);
  });

  it('書き込みがまだ進んでいなければ、そのまま（fromRel）を返す', async () => {
    const { location } = await ringWithStaleTail();
    const found = await scanFreshEnd(reader(location), {
      fromRel: 40 * 100 * 188,
      notBeforeMs: START,
      lastTotMs: START + 35_000,
      maxAheadBytes: 100 * 1024 * 1024,
    });
    expect(found.endRel).toBe(40 * 100 * 188);
    expect(found.lastTotMs).toBe(START + 35_000);
  });

  it('折り返しをまたいだ新しいデータも、同じ判定で読める', async () => {
    // 書き込みは8パケット目から始まり、ファイルの終端で0に戻る。戻った先にも新しいデータが続く
    const total = 6000;
    const fresh = syntheticTs({ seconds: 40, startMs: START });
    const stale = syntheticTs({ seconds: 20, startMs: START - 86_400_000 });
    const size = total * 188;
    // 新しいデータの先頭を、ファイルの終端の手前1000パケットに置き、残りを先頭へ折り返す
    const startPos = size - 1000 * 188;
    const image = Buffer.alloc(size);
    stale.copy(image, 0, 0, Math.min(stale.length, size));
    fresh.copy(image, startPos, 0, 1000 * 188);
    fresh.copy(image, 0, 1000 * 188, 1000 * 188 + Math.min(fresh.length - 1000 * 188, startPos));
    const tsFile = join(dir, 'wrap.ts');
    await writeFile(tsFile, image);
    const location = { tsFile, startPos, fileSize: size };
    const found = await scanFreshEnd(reader(location), {
      fromRel: 0,
      notBeforeMs: START,
      lastTotMs: null,
      maxAheadBytes: 100 * 1024 * 1024,
    });
    expect(found.endRel).toBe(35 * 100 * 188);
  });

  it('TOTがまったくない領域（未書き込み）では進まない', async () => {
    const tsFile = join(dir, 'zero.ts');
    await writeFile(tsFile, Buffer.alloc(188 * 200_000));
    const found = await scanFreshEnd(
      (rel, length) => readRing({ tsFile, startPos: 0, fileSize: 188 * 200_000 }, rel, length),
      { fromRel: 0, notBeforeMs: START, lastTotMs: null, maxAheadBytes: 100 * 1024 * 1024 },
    );
    expect(found.endRel).toBe(0);
    expect(found.lastTotMs).toBeNull();
  });

  it('前のTOTより時刻が戻るデータは古いとみなす', async () => {
    const mixed = Buffer.concat([
      totPacket(START + 10_000, 0),
      videoPayloadPacket(1),
      totPacket(START + 15_000, 2),
      videoPayloadPacket(3),
      totPacket(START + 5_000, 4),
      // TSReaderは同期バイトが6つ続いて初めて読み始める（実際のリングは5000パケットずつ読む）
      videoPayloadPacket(5),
    ]);
    const found = await scanFreshEnd(() => Promise.resolve(mixed), {
      fromRel: 0,
      notBeforeMs: START,
      lastTotMs: null,
      maxAheadBytes: 1024 * 1024,
    });
    expect(found.endRel).toBe(188 * 2);
    expect(found.lastTotMs).toBe(START + 15_000);
  });
});
