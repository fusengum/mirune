import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTree } from './test-helpers';

/*
 * mirakc Bの番組情報のジョブのcommand（collect-eits.sh。docs/design/epg-sources.md §2.2）の試験。
 * mirakc-aribとtimeoutは偽物に差し替え、電波ごとに「写す・受ける・飛ばす」のどれになるかを見る。
 */

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'collect-eits.sh');

let root: string;
let dir: string;
let env: NodeJS.ProcessEnv;

/** 日本時間の今日（スクリプトはTZ=Asia/Tokyoのdateで決める） */
const today = () => new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mirune-collect-eits-'));
  dir = join(root, 'epg');
  mkdirSync(dir);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const arib = join(bin, 'mirakc-arib');
  // 受けたときの印として、引数と標準入力を出す
  writeFileSync(arib, `#!/bin/sh\nprintf 'ARIB %s\\n' "$*"\ncat\n`);
  // timeout 600 <コマンド>… のコマンドをそのまま動かす（macOSにはtimeoutがない）
  writeFileSync(join(bin, 'timeout'), `#!/bin/sh\nshift\nexec "$@"\n`);
  chmodSync(arib, 0o755);
  chmodSync(join(bin, 'timeout'), 0o755);
  env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    TZ: 'Asia/Tokyo',
    MIRUNE_EPG_DIR: dir,
  };
});

afterEach(() => {
  removeTree(root);
});

const run = (args: string[], input = 'TS') =>
  spawnSync('bash', [script, ...args], { env, input, encoding: 'utf8', timeout: 10_000 });

const ready = () => {
  writeFileSync(join(dir, 'ready'), '');
};

describe('mirune-collect-eits', () => {
  it('置き場にreadyがない（workerがまだ書いていない）ときは、すべて受ける', () => {
    const result = run(['--sids=1025', '--sids=1024', '--xsids=1031']);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('ARIB collect-eits --sids=1025 --sids=1024 --xsids=1031\nTS');
  });

  it('写す：今日の日付の、sidsの組（小さい順）のファイルがあれば、それを出して終わる。TSは読まない', () => {
    ready();
    mkdirSync(join(dir, 'copy', today()), { recursive: true });
    writeFileSync(join(dir, 'copy', today(), '101-102.jsonl'), '{"tableId":80}\n');
    const result = run(['--sids=102', '--sids=101']);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('{"tableId":80}\n');
    // 局ロゴの収集が見る、ジョブが動いている印
    expect(existsSync(join(dir, 'job-seen'))).toBe(true);
  });

  it('受ける：collect/<sidsの組> があれば、mirakc-arib collect-eitsを動かす', () => {
    ready();
    mkdirSync(join(dir, 'collect'));
    writeFileSync(join(dir, 'collect', '1024-1025'), '');
    const result = run(['--sids=1025', '--sids=1024']);
    expect(result.stdout).toBe('ARIB collect-eits --sids=1025 --sids=1024\nTS');
  });

  it('飛ばす：どちらもなければ、何も出さずに終わる。前の日の写しは使わない', () => {
    ready();
    mkdirSync(join(dir, 'copy', '2000-01-01'), { recursive: true });
    writeFileSync(join(dir, 'copy', '2000-01-01', '101.jsonl'), '{"old":true}\n');
    const result = run(['--sids=101']);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });

  it('知らない引数は断る', () => {
    expect(run(['--foo']).status).toBe(2);
  });
});
