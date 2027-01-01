import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTree } from './test-helpers';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'tune.sh');

let root: string;
let fake: string;
let fakeRecpt1: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mirune-tune-'));
  fake = join(root, 'recisdb');
  // 作り物のrecisdb：受けた引数を1行ずつ出す
  writeFileSync(fake, '#!/bin/sh\nfor a in "$@"; do echo "$a"; done\n');
  chmodSync(fake, 0o755);
  fakeRecpt1 = join(root, 'recpt1');
  writeFileSync(fakeRecpt1, '#!/bin/sh\necho recpt1\nfor a in "$@"; do echo "$a"; done\n');
  chmodSync(fakeRecpt1, 0o755);
});

afterEach(() => {
  removeTree(root);
});

const tune = (...args: string[]) =>
  execFileSync('sh', [script, ...args], { env: { RECISDB: fake, RECPT1: fakeRecpt1 } })
    .toString()
    .trim()
    .split('\n');

describe('mirune-tune', () => {
  it('地デジは局の表の「27」をrecisdbの「T27」に直し、復号はしない', () => {
    expect(tune('/dev/dvb/adapter2/frontend0', 'GR', '27')).toEqual([
      'tune',
      '--device',
      '/dev/dvb/adapter2/frontend0',
      '--channel',
      'T27',
      '--no-decode',
      '-',
    ]);
  });

  it('BSとCSはチャンネルの書き方をそのまま渡す', () => {
    expect(tune('/dev/dvb/adapter0/frontend0', 'BS', 'BS15_0')[4]).toBe('BS15_0');
    expect(tune('/dev/dvb/adapter0/frontend0', 'CS', 'CS2')[4]).toBe('CS2');
  });

  it('PX系のchardev版はrecisdbで受ける', () => {
    expect(tune('/dev/px4video2', 'BS', 'BS15_0')[0]).toBe('tune');
  });

  it('PT1・PT2・PT3のchardev版は、recpt1で局の表の書き方のまま受ける（LNBの給電を切らない）', () => {
    expect(tune('/dev/pt3video2', 'GR', '27')).toEqual([
      'recpt1',
      '--device',
      '/dev/pt3video2',
      '27',
      '-',
      '-',
    ]);
    expect(tune('/dev/pt3video0', 'BS', 'BS15_0')).toEqual([
      'recpt1',
      '--device',
      '/dev/pt3video0',
      'BS15_0',
      '-',
      '-',
    ]);
    expect(tune('/dev/pt1video1', 'CS', 'CS2')).toEqual([
      'recpt1',
      '--device',
      '/dev/pt1video1',
      'CS2',
      '-',
      '-',
    ]);
  });

  it('--lnbなら、BS・CSのときだけアンテナへ電源を送る（recisdbは15v、recpt1は15）', () => {
    expect(tune('--lnb', '/dev/dvb/adapter0/frontend0', 'BS', 'BS15_0')).toEqual([
      'tune',
      '--device',
      '/dev/dvb/adapter0/frontend0',
      '--channel',
      'BS15_0',
      '--lnb',
      '15v',
      '--no-decode',
      '-',
    ]);
    expect(tune('--lnb', '/dev/pt3video0', 'CS', 'CS2')).toEqual([
      'recpt1',
      '--device',
      '/dev/pt3video0',
      '--lnb',
      '15',
      'CS2',
      '-',
      '-',
    ]);
    // 地デジでは送らない
    expect(tune('--lnb', '/dev/dvb/adapter2/frontend0', 'GR', '27')).not.toContain('--lnb');
  });
});
