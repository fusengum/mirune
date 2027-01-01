import { execFileSync } from 'node:child_process';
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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTree } from './test-helpers';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'contract-check.sh');

let root: string;
let state: string;
let fake: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mirune-contract-'));
  state = join(root, 'state');
  fake = join(root, 'arib-b25-stream-test');
  mkdirSync(state, { recursive: true });
});

afterEach(() => {
  removeTree(root);
});

/** 作り物の復号器。標準入力を出力に写し、標準エラーに本物と同じ形の統計を出す */
function setDecoder(stderr: string) {
  writeFileSync(join(root, 'stderr.txt'), stderr);
  writeFileSync(fake, `#!/bin/sh\ncat\ncat "${root}/stderr.txt" >&2\n`);
  chmodSync(fake, 0o755);
}

/** 本物の出力（進み具合は\\rで行頭に戻る） */
const UNPURCHASED =
  'processing:   0.00 MB/s\rprocessing:   1.45 MB/s\r' +
  'warning - unpurchased ECM is detected\n' +
  '  channel:               218\n  unpurchased ECM count: 8\n  last ECM error code:   a106\n' +
  '  undecrypted TS packet: 89048\n  total TS packet:       90632\n' +
  'warning - unpurchased ECM is detected\n' +
  '  channel:               318\n  unpurchased ECM count: 3\n  last ECM error code:   a106\n' +
  '  undecrypted TS packet: 125990\n  total TS packet:       127574\n';
const NO_CARD = 'error - failed on B_CAS_CARD::init() : code=-3\n';

function handle(id: string, withInput = true) {
  if (withInput) writeFileSync(join(state, `contract-${id}.ts`), 'TSDATA');
  writeFileSync(join(state, 'check-contract'), `id=${id}\n`);
  execFileSync('sh', ['-c', `. "${script}"; handle_contract_request; wait`], {
    env: { PATH: process.env.PATH ?? '', STATE_DIR: state, B25_STREAM_TEST: fake },
    stdio: 'ignore',
  });
  const text = existsSync(join(state, 'contract.result'))
    ? readFileSync(join(state, 'contract.result'), 'utf8')
    : '';
  const field = (name: string) => new RegExp(`^${name}=(.*)$`, 'm').exec(text)?.[1];
  return { text, field, unpurchased: [...text.matchAll(/^unpurchased=(.*)$/gm)].map((m) => m[1]) };
}

describe('contract-check.sh（有料の局をカードで確かめる）', () => {
  it('契約のない局の番号と数だけを写し、入力を消して出力を置く', () => {
    setDecoder(UNPURCHASED);
    const r = handle('abc-1');
    expect(r.field('id')).toBe('abc-1');
    expect(r.field('tool')).toBe('1');
    expect(r.field('card')).toBe('ok');
    expect(r.unpurchased).toEqual(['218:8', '318:3']);
    expect(r.text).not.toContain('a106');
    expect(r.text).not.toContain('processing');
    expect(existsSync(join(state, 'check-contract'))).toBe(false);
    expect(existsSync(join(state, 'contract-abc-1.ts'))).toBe(false);
    expect(readFileSync(join(state, 'contract-abc-1.out.ts'), 'utf8')).toBe('TSDATA');
    expect(existsSync(join(state, '.contract.running'))).toBe(false);
  });

  it('契約のない局がなければ行はなく、card=ok', () => {
    setDecoder('processing:   1.00 MB/s\r');
    const r = handle('id2');
    expect(r.field('card')).toBe('ok');
    expect(r.unpurchased).toEqual([]);
  });

  it('カードを使えなければ card=error', () => {
    setDecoder(NO_CARD);
    expect(handle('id3').field('card')).toBe('error');
  });

  it('入力がなければ card=error、復号器がなければ tool=0', () => {
    setDecoder('');
    expect(handle('id4', false).field('card')).toBe('error');
    writeFileSync(join(state, 'check-contract'), 'id=id5\n');
    execFileSync('sh', ['-c', `. "${script}"; handle_contract_request; wait`], {
      env: { PATH: process.env.PATH ?? '', STATE_DIR: state, B25_STREAM_TEST: join(root, 'none') },
      stdio: 'ignore',
    });
    expect(readFileSync(join(state, 'contract.result'), 'utf8')).toMatch(/^tool=0$/m);
  });

  it('形の違うidは受けない', () => {
    setDecoder('');
    writeFileSync(join(state, 'check-contract'), 'id=../x\n');
    execFileSync('sh', ['-c', `. "${script}"; handle_contract_request; wait`], {
      env: { PATH: process.env.PATH ?? '', STATE_DIR: state, B25_STREAM_TEST: fake },
      stdio: 'ignore',
    });
    expect(existsSync(join(state, 'contract.result'))).toBe(false);
    expect(existsSync(join(state, 'check-contract'))).toBe(false);
  });
});
