import { type ChildProcess, spawn } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRedecoder } from './redecode';

/* 全録のコンテナの側は、本物のスクリプト（deploy/mirakc/redecode.sh）に作り物の復号器を付けて動かす */
const script = fileURLToPath(new URL('../../../../deploy/mirakc/redecode.sh', import.meta.url));

let root: string;
let state: string;
let side: ChildProcess | undefined;

/** 全録のコンテナの見張りの代わり。復号器は、標準入力を大文字にして写す（通ったことが分かるように） */
function startMirakcSide(decoderBody = 'tr a-z A-Z') {
  const decoder = join(root, 'arib-b25-stream-test');
  writeFileSync(decoder, `#!/bin/sh\n${decoderBody}\n`);
  chmodSync(decoder, 0o755);
  side = spawn(
    'sh',
    ['-c', `. "${script}"; while :; do handle_redecode_request; sleep 0.1; done`],
    {
      env: { PATH: process.env.PATH ?? '', STATE_DIR: state, B25_STREAM_TEST: decoder },
      stdio: 'ignore',
      detached: true,
    },
  );
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mirune-redecode-adapter-'));
  state = join(root, 'state');
  await mkdir(state);
});

afterEach(async () => {
  if (side?.pid !== undefined) {
    try {
      process.kill(-side.pid, 'SIGKILL');
    } catch {
      // もう終わっている
    }
  }
  side = undefined;
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const leftovers = () =>
  readdirSync(state).filter((name) => name.startsWith('redecode') && name !== 'redecode.result');

describe('createRedecoder（全録のコンテナの復号器で解き直す）', () => {
  it('元を復号器に通してdestに書き、パイプと要求を片づける。進んだ量を知らせる', async () => {
    startMirakcSide();
    const src = join(root, 'src.ts');
    const dest = join(root, 'out.ts');
    writeFileSync(src, 'abc'.repeat(100_000));
    const seen: number[] = [];
    const ok = await createRedecoder(state)({ src, dest, onBytes: (n) => seen.push(n) });
    expect(ok).toBe(true);
    expect(readFileSync(dest, 'utf8')).toBe('ABC'.repeat(100_000));
    expect(seen.at(-1)).toBe(300_000);
    expect(leftovers()).toEqual([]);
  });

  it('全録のコンテナが応えなければfalse。要求もパイプも残さない', async () => {
    const src = join(root, 'src.ts');
    writeFileSync(src, 'abc');
    const ok = await createRedecoder(state, { acceptTimeoutMs: 300 })({
      src,
      dest: join(root, 'out.ts'),
    });
    expect(ok).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it('状態ディレクトリがなければfalse', async () => {
    const src = join(root, 'src.ts');
    writeFileSync(src, 'abc');
    expect(await createRedecoder(join(root, 'none'))({ src, dest: join(root, 'out.ts') })).toBe(
      false,
    );
  });

  it('続けて頼んでも1本ずつ動き、どれも通る', async () => {
    // 復号器が2本重なって動いたら、印を残す
    startMirakcSide(
      `if ! mkdir "${root}/busy" 2>/dev/null; then touch "${root}/overlap"; fi\ntr a-z A-Z\nrmdir "${root}/busy"`,
    );
    const redecode = createRedecoder(state);
    const names = ['a', 'b', 'c'];
    for (const name of names) writeFileSync(join(root, `${name}.ts`), name.repeat(1000));
    const results = await Promise.all(
      names.map((name) =>
        redecode({ src: join(root, `${name}.ts`), dest: join(root, `${name}.out`) }),
      ),
    );
    expect(results).toEqual([true, true, true]);
    for (const name of names) {
      expect(readFileSync(join(root, `${name}.out`), 'utf8')).toBe(name.toUpperCase().repeat(1000));
    }
    expect(existsSync(join(root, 'overlap'))).toBe(false);
  });

  it('復号器が読まずに終わったら（カードを使えない）、失敗するか、短い出力になる。待ち続けない', async () => {
    startMirakcSide('exit 0');
    const src = join(root, 'src.ts');
    const dest = join(root, 'out.ts');
    writeFileSync(src, 'abc'.repeat(100_000));
    const ok = await createRedecoder(state)({ src, dest }).catch(() => 'failed' as const);
    expect(ok === 'failed' || readFileSync(dest).length < 300_000).toBe(true);
    expect(leftovers()).toEqual([]);
  });

  it('止める合図で止まり、パイプを片づける', async () => {
    startMirakcSide('sleep 30');
    const src = join(root, 'src.ts');
    writeFileSync(src, 'abc');
    const stop = new AbortController();
    setTimeout(() => {
      stop.abort();
    }, 500);
    await expect(
      createRedecoder(state)({ src, dest: join(root, 'out.ts'), signal: stop.signal }),
    ).rejects.toThrow();
    expect(leftovers()).toEqual([]);
  });
});
