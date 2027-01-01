import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TSREADEX_ARGS, pipeThroughTsreadex } from './tsreadex';

let dir: string;
/** 引数を無視して、標準入力をそのまま標準出力へ写す作り物 */
let fake: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mirune-tsreadex-'));
  fake = join(dir, 'tsreadex');
  await writeFile(fake, '#!/bin/sh\nexec cat\n');
  await chmod(fake, 0o755);
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const collect = (stream: PassThrough): Promise<Buffer> =>
  new Promise((resolve) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
  });

describe('TSREADEX_ARGS', () => {
  it('局を1つに絞り、副音声がなければ主音声を写し、字幕を補い、文字スーパーを除き、標準入力から読む', () => {
    expect(TSREADEX_ARGS).toEqual([
      ...['-x', '18/38/39', '-n', '-1', '-a', '1', '-b', '3', '-c', '5', '-u', '2'],
      '-',
    ]);
  });
});

describe('pipeThroughTsreadex', () => {
  it('入力をtsreadexに通して出力先へ流し、tsreadexが終われば出力先を閉じる', async () => {
    const out = new PassThrough();
    const received = collect(out);
    const data = Buffer.alloc(1024 * 1024, 0x47);
    const result = await pipeThroughTsreadex({
      tsreadex: fake,
      out,
      signal: new AbortController().signal,
      onStdin: (stdin) => {
        stdin.end(data);
      },
    });
    expect(result.exitCode).toBe(0);
    expect((await received).equals(data)).toBe(true);
  });

  it('出力先が先に閉じたら、tsreadexを止めて失敗にする', async () => {
    const out = new PassThrough();
    out.destroy();
    await expect(
      pipeThroughTsreadex({
        tsreadex: fake,
        out,
        signal: new AbortController().signal,
        onStdin: (stdin) => {
          stdin.end(Buffer.alloc(64 * 1024, 0x47));
        },
      }),
    ).rejects.toThrow('tsreadexの出力先が閉じている');
  });
});
