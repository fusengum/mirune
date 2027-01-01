import { execFile } from 'node:child_process';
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
const script = join(here, 'scan.sh');
const run = promisify(execFile);

let root: string;
let state: string;
let fake: string;

const TUNERS = [
  'Available ISDB-T tuners:',
  '  [V4L-DVB] Earthsoft PT3 (ISDB-T) (/dev/dvb/adapter1/frontend0) (Busy)',
  'Available ISDB-S tuners:',
  '  [V4L-DVB] Earthsoft PT3 (ISDB-S) (/dev/dvb/adapter0/frontend0)',
].join('\n');

const CHANNELS = JSON.stringify({
  Terrestrial: [
    { physical_channel: 'T27', services: [{ service_id: 1024 }, { service_id: 1025 }] },
    { physical_channel: 'T26', services: [{ service_id: 1032 }] },
  ],
  BS: [{ physical_channel: 'BS15/TS0', services: [{ service_id: 101 }] }],
  CS: [],
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mirune-isdb-scan-'));
  state = join(root, 'state');
  fake = join(root, 'isdb-scanner');
  mkdirSync(state, { recursive: true });
});

afterEach(() => {
  removeTree(root);
});

/**
 * 作り物のisdb-scanner。--list-tunersなら一覧を出し、それ以外は引数の出力先にChannels.jsonを書く。
 * how：ok（書く）、none（書かずに終了コード0。recisdbがないときの本物と同じ）、broken（JSONでないものを書く）、slow（止まらない）
 */
function setScanner(how: 'ok' | 'none' | 'broken' | 'slow' = 'ok') {
  writeFileSync(join(root, 'tuners.txt'), TUNERS);
  writeFileSync(join(root, 'channels.json'), CHANNELS);
  const body =
    how === 'ok'
      ? `cp "${root}/channels.json" "$out/Channels.json"`
      : how === 'broken'
        ? `echo oops > "$out/Channels.json"`
        : how === 'slow'
          ? 'sleep 30'
          : 'echo "recisdb not found."';
  writeFileSync(
    fake,
    `#!/bin/sh\necho "$COLUMNS:$NO_COLOR" > "${root}/env.txt"\nif [ "$1" = --list-tuners ]; then cat "${root}/tuners.txt"; exit 0; fi\necho "$*" > "${root}/args.txt"\nfor out; do :; done\necho scanning\n${body}\n`,
  );
  chmodSync(fake, 0o755);
}

const env = (extra: Record<string, string> = {}) => ({
  PATH: process.env.PATH ?? '',
  STATE_DIR: state,
  ISDB_SCANNER: fake,
  ...extra,
});

const result = () =>
  Object.fromEntries(
    readFileSync(join(state, 'isdb-scan.d', 'result'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => line.split('=') as [string, string]),
  );

/** 要求を置いて受けさせ、裏のスキャンが終わるまで待つ */
async function handle(request: string, extra: Record<string, string> = {}) {
  writeFileSync(join(state, 'isdb-scan'), request);
  await run('sh', ['-c', `. "${script}"; handle_isdb_scan_request; wait`], {
    env: env(extra),
    timeout: 20_000,
  });
}

describe('要求（isdb-scan）', () => {
  it('listはチューナーの一覧を取り、結果を書いて要求を消す。折り返しと色を止めて呼ぶ', async () => {
    setScanner();
    await handle('id=abc-1\nmode=list\n');
    expect(existsSync(join(state, 'isdb-scan'))).toBe(false);
    expect(readFileSync(join(state, 'isdb-scan.d', 'tuners.txt'), 'utf8')).toBe(TUNERS);
    expect(result()).toMatchObject({ id: 'abc-1', mode: 'list', status: 'done', by: 'web' });
    expect(readFileSync(join(root, 'env.txt'), 'utf8').trim()).toBe('500:1');
  });

  it('scanは一覧を取り直してからスキャンし、Channels.jsonと放送の種類ごとの局の数を置く', async () => {
    setScanner();
    await handle('id=s1\nmode=scan\n');
    expect(result()).toMatchObject({
      id: 's1',
      mode: 'scan',
      status: 'done',
      gr: '3',
      bs: '1',
      cs: '0',
    });
    expect(readFileSync(join(state, 'isdb-scan.d', 'Channels.json'), 'utf8')).toBe(CHANNELS);
    expect(readFileSync(join(state, 'isdb-scan.d', 'log.txt'), 'utf8')).toContain('scanning');
    // あとの一覧の取り直しが result を上書きしても、スキャンの結果の写しは残る
    expect(readFileSync(join(state, 'isdb-scan.d', 'scan-result'), 'utf8')).toContain('id=s1\n');
    await handle('id=l2\nmode=list\n');
    expect(result()).toMatchObject({ id: 'l2', mode: 'list' });
    expect(readFileSync(join(state, 'isdb-scan.d', 'scan-result'), 'utf8')).toContain('gr=3\n');
    expect(existsSync(join(state, '.isdb-scan.running'))).toBe(false);
  });

  it('lnb=1なら、スキャンでアンテナへ給電する（ないときは付けない）', async () => {
    setScanner();
    await handle('id=s2\nmode=scan\nlnb=1\n');
    expect(result()).toMatchObject({ id: 's2', status: 'done' });
    expect(readFileSync(join(root, 'args.txt'), 'utf8')).toMatch(/^--lnb 15v /);
    await handle('id=s3\nmode=scan\n');
    expect(readFileSync(join(root, 'args.txt'), 'utf8')).not.toContain('--lnb');
  });

  it('Channels.jsonができなければ（終了コードが0でも）failedにし、前の結果のChannels.jsonは残す', async () => {
    setScanner();
    await handle('id=s1\nmode=scan\n');
    setScanner('none');
    await handle('id=s2\nmode=scan\n');
    expect(result()).toMatchObject({ id: 's2', status: 'failed' });
    expect(readFileSync(join(state, 'isdb-scan.d', 'Channels.json'), 'utf8')).toBe(CHANNELS);
    setScanner('broken');
    await handle('id=s3\nmode=scan\n');
    expect(result()).toMatchObject({ id: 's3', status: 'failed' });
  });

  it('上限を過ぎたらtimeout', async () => {
    setScanner('slow');
    await handle('id=s4\nmode=scan\n', { ISDB_SCAN_TIMEOUT: '1' });
    expect(result()).toMatchObject({ id: 's4', status: 'timeout' });
  });

  it('形の合わない要求は消すだけ。スキャンが動いている間に届いた要求は受けない', async () => {
    setScanner();
    await handle('id=bad id\nmode=list\n');
    expect(existsSync(join(state, 'isdb-scan'))).toBe(false);
    expect(existsSync(join(state, 'isdb-scan.d', 'result'))).toBe(false);
    await handle('id=x\nmode=rm\n');
    expect(existsSync(join(state, 'isdb-scan.d', 'result'))).toBe(false);
    writeFileSync(join(state, '.isdb-scan.running'), String(Math.floor(Date.now() / 1000)));
    await handle('id=y\nmode=list\n');
    expect(existsSync(join(state, 'isdb-scan'))).toBe(true);
  });
});

describe('インストーラーから直に呼ぶ', () => {
  it('scan.sh list・scanは同じ置き場に by=installer で書き、成否を終了コードで返す', async () => {
    setScanner();
    await run('sh', [script, 'list'], { env: env() });
    expect(result()).toMatchObject({ mode: 'list', status: 'done', by: 'installer' });
    await run('sh', [script, 'scan'], { env: env() });
    expect(result()).toMatchObject({ mode: 'scan', status: 'done', by: 'installer', gr: '3' });
    setScanner('none');
    await expect(run('sh', [script, 'scan'], { env: env() })).rejects.toMatchObject({ code: 1 });
  });
});
