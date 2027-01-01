import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { buildTs } from '../testing/ts-fixture';
import { DirectPump, isMirakcUnreachable, readHead } from './convert-direct';
import { TimeshiftLocationError } from '@mirune/shared/mirakc';

async function pump(source: Buffer, copyPath: string | null) {
  const stream = Readable.from([source.subarray(0, 5000), source.subarray(5000)], {
    objectMode: false,
  });
  const { head, iterator } = await readHead(stream, 4000);
  const p = new DirectPump(
    head,
    iterator,
    stream,
    () => undefined,
    copyPath === null ? null : createWriteStream(copyPath),
  );
  const out: Buffer[] = [];
  const sink = new PassThrough();
  sink.on('data', (c: Buffer) => out.push(c));
  await p.run(sink);
  return { p, out: Buffer.concat(out) };
}

describe('DirectPump', () => {
  it('流したバイトと同じ中身をコピーへ書く', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mirune-pump-'));
    try {
      const ts = buildTs({ videoPackets: 300, audioPackets: 80, dataPackets: 20 });
      const { p, out } = await pump(ts, join(dir, 'src.ts'));
      expect(out.equals(ts)).toBe(true);
      expect(p.bytes).toBe(ts.length);
      expect(p.copyComplete).toBe(true);
      expect((await readFile(join(dir, 'src.ts'))).equals(ts)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('コピーを書けなくても流し込みは続け、コピーは完了にしない', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mirune-pump-'));
    try {
      const ts = buildTs({ videoPackets: 300, audioPackets: 80, dataPackets: 20 });
      const { p, out } = await pump(ts, join(dir, 'missing', 'src.ts'));
      expect(out.equals(ts)).toBe(true);
      expect(p.bytes).toBe(ts.length);
      expect(p.copyComplete).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('DirectPump.abort（元の読みで固まったまま待つ書き手を抜けさせる）', () => {
  it('元が何も返さなくなっても、打ち切れば流し込みが終わる', async () => {
    const source = new Readable({
      read() {
        // 何も返さない（固まった元）
      },
    });
    source.push(buildTs({ videoPackets: 30, audioPackets: 8, dataPackets: 2 }));
    const { head, iterator } = await readHead(source, 100);
    const p = new DirectPump(head, iterator, source, () => undefined);
    const sink = new PassThrough();
    sink.resume();
    const running = p.run(sink).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    p.abort();
    await expect(running).resolves.toBeUndefined();
  });
});

describe('isMirakcUnreachable', () => {
  it('置き場が分からない・接続できない・切られた・502〜504はtrue。ほかはfalse', () => {
    expect(isMirakcUnreachable(new TimeshiftLocationError('ch_1'))).toBe(true);
    expect(
      isMirakcUnreachable(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })),
    ).toBe(true);
    expect(isMirakcUnreachable(Object.assign(new Error('x'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isMirakcUnreachable(new Error('記録がない'))).toBe(false);
  });
});
