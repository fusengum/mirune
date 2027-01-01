import { execFile, execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTree } from './test-helpers';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'redecode.sh');
const run = promisify(execFile);

let root: string;
let state: string;
let fake: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mirune-redecode-'));
  state = join(root, 'state');
  fake = join(root, 'arib-b25-stream-test');
  mkdirSync(state, { recursive: true });
});

afterEach(() => {
  removeTree(root);
});

/** 作り物の復号器。引数を控え、標準入力を大文字にして出力に写し（通ったことが分かるように）、標準エラーに文を出す */
function setDecoder(stderr = '') {
  writeFileSync(join(root, 'stderr.txt'), stderr);
  writeFileSync(
    fake,
    `#!/bin/sh\necho "$*:" > "${root}/args.txt"\ntr a-z A-Z\ncat "${root}/stderr.txt" >&2\n`,
  );
  chmodSync(fake, 0o755);
}

function makePipes(id: string) {
  execFileSync('mkfifo', [join(state, `redecode-${id}.in`), join(state, `redecode-${id}.out`)]);
}

/** 要求を置いてredecode.shに受けさせ、パイプに流して、出てきたものとログを返す */
async function handle(id: string, input: string, decoder = fake) {
  writeFileSync(join(state, 'redecode'), `id=${id}\n`);
  const shell = run('sh', ['-c', `. "${script}"; handle_redecode_request; wait`], {
    env: { PATH: process.env.PATH ?? '', STATE_DIR: state, B25_STREAM_TEST: decoder },
    timeout: 20_000,
  });
  const writer = run('sh', [
    '-c',
    'printf %s "$0" > "$1"',
    input,
    join(state, `redecode-${id}.in`),
    // 相手が読まずに閉じたとき（復号器がない、カードを使えない）の書き込みの失敗は、ここでは見ない
  ]).catch(() => undefined);
  const reader = run('cat', [join(state, `redecode-${id}.out`)]);
  const [{ stderr }, , { stdout }] = await Promise.all([shell, writer, reader]);
  return { output: stdout, log: stderr };
}

describe('redecode.sh（暗号のまま録られた録画を解き直す）', () => {
  it('パイプのinを復号器に通してoutへ流し、要求と印を消す。データは状態ディレクトリに置かない', async () => {
    setDecoder();
    makePipes('abc-1');
    const r = await handle('abc-1', 'tsdata');
    expect(r.output).toBe('TSDATA');
    expect(existsSync(join(state, 'redecode'))).toBe(false);
    expect(existsSync(join(state, '.redecode.running'))).toBe(false);
    // 進み具合は出させない
    expect(readFileSync(join(root, 'args.txt'), 'utf8')).toBe('-v 0:\n');
    expect(r.log).toContain('解き直し（abc-1）が終わった');
  });

  it('カードを使えなかったことをログに残す。復号器の出力そのものは残さない', async () => {
    setDecoder('error - failed on B_CAS_CARD::init() : code=-3\n');
    makePipes('id2');
    const r = await handle('id2', 'x');
    expect(r.log).toContain('カードを使えなかった');
    expect(r.log).not.toContain('code=-3');
  });

  it('復号器がなければ、パイプを開いてすぐ閉じる（相手を待たせ続けない）', async () => {
    makePipes('id3');
    const r = await handle('id3', 'x', join(root, 'none'));
    expect(r.output).toBe('');
    expect(r.log).toContain('復号器がない');
  });

  it('動いている間に届いた要求は受けない（1本ずつ）。上限を過ぎた印は消して受ける', () => {
    setDecoder();
    const once = () =>
      execFileSync('sh', ['-c', `. "${script}"; handle_redecode_request; wait`], {
        env: { PATH: process.env.PATH ?? '', STATE_DIR: state, B25_STREAM_TEST: fake },
        stdio: 'ignore',
      });
    writeFileSync(join(state, '.redecode.running'), `${Math.floor(Date.now() / 1000)}\n`);
    writeFileSync(join(state, 'redecode'), 'id=id4\n');
    once();
    expect(existsSync(join(state, 'redecode'))).toBe(true);
    // 古い印（上限より前）。パイプがないので、受けて何もしない
    writeFileSync(join(state, '.redecode.running'), '1\n');
    once();
    expect(existsSync(join(state, 'redecode'))).toBe(false);
    expect(existsSync(join(state, '.redecode.running'))).toBe(false);
  });

  it('形の違うidは受けない', () => {
    setDecoder();
    writeFileSync(join(state, 'redecode'), 'id=../x\n');
    execFileSync('sh', ['-c', `. "${script}"; handle_redecode_request; wait`], {
      env: { PATH: process.env.PATH ?? '', STATE_DIR: state, B25_STREAM_TEST: fake },
      stdio: 'ignore',
    });
    expect(existsSync(join(state, 'redecode'))).toBe(false);
    expect(existsSync(join(state, '.redecode.running'))).toBe(false);
  });
});
