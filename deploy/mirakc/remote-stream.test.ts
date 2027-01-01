import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTree } from './test-helpers';

/*
 * ネットワーク越しのチューナーの受信コマンド（remote-stream.sh）の試験。
 * curlと復号器は偽物に差し替え、渡した引数と、ストリームの流れ（curl → 復号器 → 標準出力）を見る。
 */

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'remote-stream.sh');

let root: string;
let curlArgs: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mirune-remote-stream-'));
  curlArgs = join(root, 'curl-args');
  const curl = join(root, 'curl');
  // 引数を1行ずつ書き、ストリームの代わりに「STREAM」を出す
  writeFileSync(curl, `#!/bin/sh\nprintf '%s\\n' "$@" > '${curlArgs}'\nprintf 'STREAM'\n`);
  // B-CASの復号器：引数を確かめ、標準入力をそのまま「B25:」を付けて出す
  const b25 = join(root, 'b25');
  writeFileSync(b25, `#!/bin/sh\n[ "$*" = '-v 0' ] || exit 9\nprintf 'B25:'\ncat\n`);
  chmodSync(curl, 0o755);
  chmodSync(b25, 0o755);
  env = { ...process.env, MIRUNE_CURL: curl, MIRUNE_B25: b25 };
});

afterEach(() => {
  removeTree(root);
});

const run = (args: string[]) =>
  spawnSync('bash', [script, ...args], { env, encoding: 'utf8', timeout: 10_000 });

const base = ['--url', 'http://192.0.2.30:40772/', '--priority', '0', '--decode', '1'];

describe('mirune-remote-stream', () => {
  it('curlをそのまま動かす（decodeは渡した値）', () => {
    const result = run([...base, '--type', 'BS', '--channel', 'BS15_0']);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('STREAM');
    const args = readFileSync(curlArgs, 'utf8').trim().split('\n');
    expect(args.at(-1)).toBe('http://192.0.2.30:40772/api/channels/BS/BS15_0/stream?decode=1');
  });

  it('使用しない--card（設定に残っているもの）は受けて使わず、復号器を通さない', () => {
    const hit = run([
      ...base,
      '--type',
      'CS',
      '--channel',
      'S1733000_24704',
      '--card',
      'CS/S1733000_24704,BS/BS15_0',
    ]);
    expect(hit.status).toBe(0);
    expect(hit.stdout).toBe('STREAM');
    expect(readFileSync(curlArgs, 'utf8').trim().split('\n').at(-1)).toBe(
      'http://192.0.2.30:40772/api/channels/CS/S1733000_24704/stream?decode=1',
    );
  });

  it('優先度の負の値（ほかの録画に譲る）を渡せる', () => {
    const result = run([
      '--url',
      'http://192.0.2.30:40772',
      '--priority',
      '-1',
      '--decode',
      '0',
      '--type',
      'GR',
      '--channel',
      '27',
    ]);
    expect(result.status).toBe(0);
    expect(readFileSync(curlArgs, 'utf8')).toContain('X-Mirakurun-Priority: -1');
  });

  it('足りない・おかしい引数は、curlを動かさずに失敗する', () => {
    for (const args of [
      ['--url', 'http://192.0.2.30:40772', '--type', 'GR'],
      [...base, '--type', 'GR', '--channel', '27;rm'],
      [...base, '--type', 'G/R', '--channel', '27'],
      [...base, '--type', 'GR', '--channel', '27', '--extra', 'x'],
      ['--url', 'http://192.0.2.30:40772', '--decode', '2', '--type', 'GR', '--channel', '27'],
      [...base, '--type', 'GR', '--channel', '27', '--card'],
    ]) {
      const result = run(args);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('mirune-remote-stream:');
    }
  });
});

/*
 * 番組情報のジョブに受信が要らない電波（写す・飛ばす）では、ジョブのためには相手のマシンにつながない
 * （docs/design/epg-sources.md §2.6）。/api/tunersの答えは、mirakc 3.4.92が返した形
 */
describe('mirune-remote-stream：番組情報のジョブの受信', () => {
  const JOB = '{"id":"job:epg.update-schedules","priority":-1}';
  const VIEWER = '{"id":"192.0.2.50","agent":"mirune","priority":0}';
  const SELF = 'http://127.0.0.1:40773';
  const tuner = (pid: string, users: string) =>
    `[{"index":0,"name":"t0","types":["BS"],"command":"x","pid":${pid},"users":[${users}],` +
    '"isAvailable":true,"isRemote":false,"isFree":false,"isUsing":true,"isFault":false}]';

  let epgDir: string;
  let calls: string;

  beforeEach(() => {
    epgDir = join(root, 'mirune-epg');
    calls = join(root, 'tuners-calls');
    mkdirSync(join(epgDir, 'no-receive'), { recursive: true });
    writeFileSync(join(epgDir, 'ready'), 'mirune\n');
    writeFileSync(join(epgDir, 'no-receive', 'BS_BS15_0'), '');
    // /api/tunersには、置いてある答えを返す（3回目からは、tuners.laterがあればそれ）。ほかは上流への接続として記録する
    const curl = join(root, 'curl-job');
    writeFileSync(
      curl,
      [
        '#!/bin/sh',
        'for a in "$@"; do last="$a"; done',
        `if [ "$last" = '${SELF}/api/tuners' ]; then`,
        `  echo x >> '${calls}'`,
        `  if [ "$(wc -l < '${calls}')" -gt 2 ] && [ -f '${root}/tuners.later' ]; then exec cat '${root}/tuners.later'; fi`,
        `  exec cat '${root}/tuners'`,
        'fi',
        `printf '%s\\n' "$@" > '${curlArgs}'`,
        "printf 'STREAM'",
        '',
      ].join('\n'),
    );
    chmodSync(curl, 0o755);
    env = { ...env, MIRUNE_CURL: curl, MIRUNE_EPG_DIR: epgDir, MIRUNE_EPG_JOB_POLL: '0.05' };
  });

  // スクリプトのpid（mirakcが/api/tunersで返すpid）を答えに入れてから、同じpidのままスクリプトに置き換わる
  const runAs = (
    users: string | null,
    channel: string,
    opts: { later?: string; pid?: string; timeout?: number; mirakc?: boolean } = {},
  ) => {
    const write = (name: string, body: string) =>
      `printf '%s' '${tuner(opts.pid ?? "'$$'", body)}' > '${join(root, name)}'`;
    const setup = [
      ...(users === null ? [] : [write('tuners', users)]),
      ...(opts.later === undefined ? [] : [write('tuners.later', opts.later)]),
      'exec bash "$0" "$@"',
    ];
    const args = [...base, '--type', 'BS', '--channel', channel];
    if (opts.mirakc !== false) args.push('--mirakc', SELF);
    return spawnSync('bash', ['-c', setup.join('; '), script, ...args], {
      env,
      encoding: 'utf8',
      timeout: opts.timeout ?? 10_000,
    });
  };
  const callCount = () =>
    existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').length : 0;

  it('写す・飛ばす電波をジョブのみが使っている間は、相手のマシンにつながずに待つ', () => {
    // mirakcに止められるまで待ち続ける（ここでは時間切れで止める）
    const result = runAs(JOB, 'BS15_0', { timeout: 1_500 });
    expect(result.signal).toBe('SIGTERM');
    expect(existsSync(curlArgs)).toBe(false);
    expect(callCount()).toBeGreaterThan(2);
  });

  it('待っている間に予約録画や視聴が相乗りしたら、つなぐ', () => {
    const result = runAs(JOB, 'BS15_0', { later: `${JOB},${VIEWER}` });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('STREAM');
    expect(callCount()).toBe(3);
    expect(readFileSync(curlArgs, 'utf8').trim().split('\n').at(-1)).toBe(
      'http://192.0.2.30:40772/api/channels/BS/BS15_0/stream?decode=1',
    );
  });

  it('予約録画・視聴の受信は、1回確かめてすぐつなぐ', () => {
    const result = runAs(VIEWER, 'BS15_0');
    expect(result.stdout).toBe('STREAM');
    expect(callCount()).toBe(1);
  });

  it('受ける電波（印がない）、--mirakcがない、readyがないときは、確かめずにつなぐ', () => {
    expect(runAs(JOB, 'BS01_0').stdout).toBe('STREAM');
    expect(runAs(JOB, 'BS15_0', { mirakc: false }).stdout).toBe('STREAM');
    rmSync(join(epgDir, 'ready'));
    expect(runAs(JOB, 'BS15_0').stdout).toBe('STREAM');
    expect(callCount()).toBe(0);
  });

  it('ほかの受信のジョブ（pidが違う）、ほかのジョブ、/api/tunersを読めないときは、つなぐ', () => {
    expect(runAs(JOB, 'BS15_0', { pid: '1' }).stdout).toBe('STREAM');
    expect(runAs('{"id":"job:scan-services","priority":-1}', 'BS15_0').stdout).toBe('STREAM');
    rmSync(join(root, 'tuners'));
    expect(runAs(null, 'BS15_0').stdout).toBe('STREAM');
    expect(callCount()).toBe(3);
  });
});
