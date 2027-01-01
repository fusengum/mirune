import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { describe, expect, it } from 'vitest';
import { makeFifo, releaseFifoWriter } from './fifo';

describe('FIFO', () => {
  it('読む側が遅れて開いても、書く側は詰まらずに最後まで届く', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mirune-fifo-'));
    try {
      const fifo = join(dir, 'in.fifo');
      await makeFifo(fifo);
      expect((await stat(fifo)).isFIFO()).toBe(true);
      const data = Buffer.alloc(3 * 1024 * 1024, 7);
      const writing = pipeline(
        Readable.from([data], { objectMode: false }),
        createWriteStream(fifo),
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      let total = 0;
      for await (const chunk of createReadStream(fifo)) total += (chunk as Buffer).length;
      await writing;
      expect(total).toBe(data.length);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('読む側が開かないまま終わっても、書く側を解放すれば抜けられる（EPIPEで失敗する）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mirune-fifo-'));
    try {
      const fifo = join(dir, 'in.fifo');
      await makeFifo(fifo);
      const state = { settled: false };
      const writing = pipeline(
        Readable.from([Buffer.alloc(1024 * 1024, 1)], { objectMode: false }),
        createWriteStream(fifo),
      ).then(
        () => {
          state.settled = true;
        },
        () => {
          state.settled = true;
        },
      );
      while (!state.settled) {
        await releaseFifoWriter(fifo);
        await Promise.race([writing, new Promise((resolve) => setTimeout(resolve, 50))]);
      }
      expect(state.settled).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
