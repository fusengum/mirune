import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sweepConvertWork } from './convert-sweep';

let dir: string;
const log = pino({ level: 'silent' });
const queueOf = (mediaIds: number[]) => ({
  getJobs: () => Promise.resolve(mediaIds.map((mediaId) => ({ data: { mediaId } }))),
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mirune-sweep-'));
  for (const name of [
    '7',
    '8',
    '9',
    'cm-source',
    'cm-detect-3',
    'telop',
    'transcribe',
    'cuda-cache',
  ]) {
    await mkdir(join(dir, name), { recursive: true });
    await writeFile(join(dir, name, 'x'), '1');
  }
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('sweepConvertWork', () => {
  it('動いている・待っている変換に属さない数字の作業領域だけを消す', async () => {
    const removed = await sweepConvertWork(
      dir,
      [queueOf([7]), queueOf([9])] as never,
      log,
      join(dir, 'tmp'),
    );
    expect(removed.sort()).toEqual(['8']);
    expect((await readdir(dir)).sort()).toEqual(
      ['7', '9', 'cm-detect-3', 'cm-source', 'cuda-cache', 'telop', 'transcribe'].sort(),
    );
  });

  it('前のプロセスの変換のFIFOを消し、ほかの一時ファイルは残す', async () => {
    const tmp = join(dir, 'tmp');
    await mkdir(tmp);
    for (const name of ['mirune-8-7.fifo', 'mirune-7-1.fifo', 'other.fifo', 'mirune-x.fifo']) {
      await writeFile(join(tmp, name), '');
    }
    await sweepConvertWork(dir, [queueOf([7])] as never, log, tmp);
    expect((await readdir(tmp)).sort()).toEqual(['mirune-x.fifo', 'other.fifo']);
  });

  it('キューを読めなければ、何も消さない', async () => {
    const broken = { getJobs: () => Promise.reject(new Error('redis')) };
    expect(await sweepConvertWork(dir, [broken] as never, log)).toEqual([]);
    expect(await readdir(dir)).toContain('8');
  });
});
