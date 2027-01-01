import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { paced, yielding } from './paced';

const MB = 1024 * 1024;
const chunk = () => Buffer.alloc(MB / 8);

/** everyMsごとに1つずつ、count個の塊を出す。待った実時間をwaited.msに足す */
async function* source(count: number, everyMs: number, waited = { ms: 0 }) {
  for (let i = 0; i < count; i += 1) {
    if (everyMs > 0) {
      const at = performance.now();
      await sleep(everyMs);
      waited.ms += performance.now() - at;
    }
    yield chunk();
  }
}

async function timed(input: Readable, middle: NodeJS.ReadWriteStream) {
  let bytes = 0;
  const startedAt = Date.now();
  await pipeline(
    input,
    middle,
    new Writable({
      write(data: Buffer, _encoding, callback) {
        bytes += data.length;
        callback();
      },
    }),
  );
  return { bytes, ms: Date.now() - startedAt };
}

describe('yielding', () => {
  // 先読みで読み込みと休みが重ならないよう、1つずつ渡す
  const slow = (count: number, everyMs: number, waited?: { ms: number }) =>
    Readable.from(source(count, everyMs, waited), { highWaterMark: 1 });

  it('読むのにかかった時間に応じて休む。中身は変えない', async () => {
    const plain = await timed(slow(10, 50), yielding(0));
    const rested = await timed(slow(10, 50), yielding(3));
    expect(rested.bytes).toBe(plain.bytes);
    expect(rested.ms).toBeGreaterThan(plain.ms * 1.5);
  });

  it('1つの塊にかかる時間が短くても、ためて休む', async () => {
    // 別の回と比べるとCIの混み具合で揺れるため、同じ回で読み込みに待った時間と比べる
    const waited = { ms: 0 };
    const rested = await timed(slow(400, 1, waited), yielding(1));
    expect(rested.ms).toBeGreaterThan(waited.ms * 1.3);
  });

  it('読み書きが速ければ、ほとんど休まない（速さの上限を決めない）', async () => {
    const { bytes, ms } = await timed(Readable.from(source(400, 0)), yielding(1)); // 50MB
    expect(bytes).toBe(50 * MB);
    expect(ms).toBeLessThan(2_000);
  });
});

describe('paced', () => {
  it('決めた速さを超えず、中身は変えない', async () => {
    const { bytes, ms } = await timed(Readable.from(source(16, 0)), paced(4 * MB)); // 2MB
    expect(bytes).toBe(2 * MB);
    expect(ms).toBeGreaterThanOrEqual(450); // 2MB ÷ 4MB/s = 0.5秒
  });

  it('止まっていたあとに、遅れの全部を一気に取り戻さない', async () => {
    // 1つ目のあと2秒止まり、続けて4MBを流す。2MB/秒の上限で取り戻せるのは1秒分（2MB）まで。
    // 遅れの全部を取り戻すと、2秒の分（4MB）がすぐに通って約2.1秒で終わる
    async function* stalled() {
      yield chunk();
      await sleep(2_000);
      for (let i = 0; i < 32; i += 1) yield chunk();
    }
    const { bytes, ms } = await timed(Readable.from(stalled()), paced(2 * MB));
    expect(bytes).toBe(MB / 8 + 4 * MB);
    expect(ms).toBeGreaterThanOrEqual(2_900);
  });
});
