import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { RecordGone, type RecordReader } from '../../adapters/playback/record-reader';
import { DownloadGate, streamRecordRange } from './download';

describe('DownloadGate（同時数の上限）', () => {
  it('上限まで席を取れ、手放すと取れる。待たせず断る', () => {
    const gate = new DownloadGate(1);
    const first = gate.tryAcquire();
    expect(first).not.toBeNull();
    expect(gate.isFull).toBe(true);
    expect(gate.tryAcquire()).toBeNull();
    first?.();
    expect(gate.inUse).toBe(0);
    expect(gate.tryAcquire()).not.toBeNull();
  });

  it('手放す関数を何度呼んでも、席は1つ分しか戻らない', () => {
    const gate = new DownloadGate(2);
    const a = gate.tryAcquire();
    const b = gate.tryAcquire();
    expect(gate.isFull).toBe(true);
    a?.();
    a?.();
    a?.();
    expect(gate.inUse).toBe(1);
    expect(gate.isFull).toBe(false);
    b?.();
    expect(gate.inUse).toBe(0);
  });
});

/** 位置iのバイトがi % 251の記録。区間ごとの読み取りを記録する */
function fakeReader(
  size: number,
  hooks: {
    recordingAt?: number;
    goneAfterOpens?: number;
    shortBy?: number;
  } = {},
): { reader: RecordReader; opens: [number, number][] } {
  const opens: [number, number][] = [];
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) bytes[i] = i % 251;
  const reader: RecordReader = {
    kind: 'ring',
    head: { sizeBytes: size, durationSec: 1, recording: false, startMs: 0 },
    snapshot: () => {
      if (hooks.goneAfterOpens !== undefined && opens.length >= hooks.goneAfterOpens) {
        return Promise.reject(new RecordGone('消えた'));
      }
      return Promise.resolve({
        readableBytes: size,
        readableSec: 1,
        recording: hooks.recordingAt !== undefined && opens.length >= hooks.recordingAt,
        delaySec: null,
      });
    },
    open: (start, end) => {
      opens.push([start, end]);
      const cut = opens.length === 1 && hooks.shortBy !== undefined ? hooks.shortBy : 0;
      return Promise.resolve(Readable.from([bytes.subarray(start, end - cut)]));
    },
    peek: () => Promise.resolve(Buffer.alloc(0)),
  };
  return { reader, opens };
}

const collect = async (stream: Readable): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream as AsyncIterable<Buffer>) chunks.push(chunk);
  return Buffer.concat(chunks);
};

const expected = (start: number, end: number): Buffer =>
  Buffer.from(Array.from({ length: end - start + 1 }, (_, i) => (start + i) % 251));

describe('streamRecordRange（切り出し）', () => {
  const signal = new AbortController().signal;

  it('番組の範囲 [start, end] を、区間に分けて読み、元の並びのまま返す', async () => {
    const { reader, opens } = fakeReader(1000);
    const got = await collect(
      streamRecordRange(reader, { start: 100, end: 899, signal, sliceBytes: 300 }),
    );
    expect(got.equals(expected(100, 899))).toBe(true);
    // 区間は300バイトずつ。最後は残り
    expect(opens).toEqual([
      [100, 400],
      [400, 700],
      [700, 900],
    ]);
  });

  it('再開（途中から末尾まで）も同じ並びの続きになる', async () => {
    const { reader } = fakeReader(1000);
    const got = await collect(
      streamRecordRange(reader, { start: 640, end: 999, signal, sliceBytes: 128 }),
    );
    expect(got.equals(expected(640, 999))).toBe(true);
  });

  it('1バイトだけの範囲も返せる', async () => {
    const { reader } = fakeReader(1000);
    const got = await collect(streamRecordRange(reader, { start: 999, end: 999, signal }));
    expect(got.equals(expected(999, 999))).toBe(true);
  });

  it('途中で記録が消えたら、そこで失敗にする（続きを渡さない）', async () => {
    const { reader } = fakeReader(1000, { goneAfterOpens: 2 });
    const stream = streamRecordRange(reader, { start: 0, end: 999, signal, sliceBytes: 300 });
    await expect(collect(stream)).rejects.toThrow(RecordGone);
  });

  it('録画中の記録は読まない', async () => {
    const { reader } = fakeReader(1000, { recordingAt: 0 });
    await expect(
      collect(streamRecordRange(reader, { start: 0, end: 999, signal })),
    ).rejects.toThrow(/録画が終わっていない/);
  });

  it('区間が短く終わったら、黙って短いファイルにせず失敗にする', async () => {
    const { reader } = fakeReader(1000, { shortBy: 10 });
    await expect(
      collect(streamRecordRange(reader, { start: 0, end: 999, signal, sliceBytes: 500 })),
    ).rejects.toThrow(/最後まで読めなかった/);
  });
});
