import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTree } from './test-helpers';

const wrapper = join(dirname(fileURLToPath(import.meta.url)), 'b25-wrapper.sh');
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mirune-b25-wrapper-'));
});
afterEach(() => {
  removeTree(root);
});

describe('b25-wrapper.sh（復号器の包み）', () => {
  it('選ぶ包み（b25-select.so）を読み込ませて、本物に引数と標準入力をそのまま渡す', () => {
    const real = join(root, 'arib-b25-stream-test');
    writeFileSync(real, '#!/bin/sh\necho "preload=$LD_PRELOAD args=$*"\ncat\n');
    chmodSync(real, 0o755);
    const out = execFileSync('sh', [wrapper, '-v', '0'], {
      env: {
        PATH: process.env.PATH ?? '',
        MIRUNE_B25_REAL: real,
        MIRUNE_B25_SELECT_SO: '/x/b25-select.so',
        LD_PRELOAD: '/y/other.so',
      },
      input: 'TS',
    }).toString();
    expect(out).toBe('preload=/x/b25-select.so:/y/other.so args=-v 0\nTS');
  });
});
