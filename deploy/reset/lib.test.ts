import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/*
 * 初期化コマンドの関数（lib.sh）。dockerは使わず、渡す値だけで確かめる。
 */

const here = dirname(fileURLToPath(import.meta.url));
const libSh = join(here, 'lib.sh');

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mirune-reset-lib-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** lib.shの関数を呼ぶ。標準出力・終了コード */
function lib(script: string, input?: string, env: Record<string, string> = {}) {
  const r = spawnSync('sh', ['-c', `. "${libSh}"; ${script}`], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', ...env },
    ...(input === undefined ? {} : { input }),
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** 管理コマンドが出す形（reset plan --json）のJSONをファイルに書く */
function planFile(value: unknown): string {
  const path = join(root, 'plan.json');
  writeFileSync(path, JSON.stringify(value, null, 2));
  return path;
}

describe('json_number', () => {
  it('トップレベルの整数を出す。なければ0', () => {
    const f = planFile({ programs: 12345, keptPrograms: 7, users: 3, lines: ['x'] });
    expect(lib(`json_number "${f}" keptPrograms`).stdout).toBe('7\n');
    expect(lib(`json_number "${f}" users`).stdout).toBe('3\n');
    expect(lib(`json_number "${f}" programs`).stdout).toBe('12345\n');
    expect(lib(`json_number "${f}" nothing`).stdout).toBe('0\n');
  });

  it('項目名の一部が一致しても取り違えない（programsとprogramsWithRecording）', () => {
    const f = planFile({ programsWithRecording: 9, programs: 4, lines: [] });
    expect(lib(`json_number "${f}" programs`).stdout).toBe('4\n');
  });
});

describe('plan_lines', () => {
  it('linesの各要素を1行ずつ出す。字下げと全角の空白はそのまま', () => {
    const f = planFile({
      keptPrograms: 1,
      lines: ['  番組の記録            12,345件', '    ・2026-11-08 NHK総合　ニュース7'],
      unmatchedCount: 0,
    });
    expect(lib(`plan_lines "${f}"`).stdout).toBe(
      '  番組の記録            12,345件\n    ・2026-11-08 NHK総合　ニュース7\n',
    );
  });

  it('引用符とバックスラッシュのエスケープを戻す', () => {
    const f = planFile({ lines: ['    ・"引用"と\\と\\"の番組', '  次'], users: 1 });
    expect(lib(`plan_lines "${f}"`).stdout).toBe('    ・"引用"と\\と\\"の番組\n  次\n');
  });

  it('linesのあとの項目を拾わない', () => {
    const f = planFile({ lines: ['  a'], users: 3 });
    expect(lib(`plan_lines "${f}"`).stdout).toBe('  a\n');
  });
});

describe('plan_is_valid', () => {
  it('linesとkeptProgramsとusersがそろっていれば有効', () => {
    expect(
      lib(`plan_is_valid "${planFile({ keptPrograms: 0, users: 1, lines: ['a'] })}"`).status,
    ).toBe(0);
  });
  it('足りなければ無効（古いworkerのイメージが別の形を出したとき）', () => {
    expect(lib(`plan_is_valid "${planFile({ users: 1, lines: ['a'] })}"`).status).not.toBe(0);
    expect(lib(`plan_is_valid "${planFile({ keptPrograms: 0, users: 1 })}"`).status).not.toBe(0);
    writeFileSync(join(root, 'bad.json'), 'エラー');
    expect(lib(`plan_is_valid "${join(root, 'bad.json')}"`).status).not.toBe(0);
  });
});

describe('host_matches（ホスト名の照合）', () => {
  it.each([
    ['rec-server', 'rec-server', true],
    ['  rec-server \r\n', 'rec-server', true],
    ['rec-server\n', 'rec-server', true],
    ['rec', 'rec-server', false],
    ['REC-SERVER', 'rec-server', false],
    ['rec-server extra', 'rec-server', false],
    ['', 'rec-server', false],
    ['', '', false],
    ['yes', 'rec-server', false],
  ])('入力 %j、ホスト名 %jは %s', (typed, host, ok) => {
    const r = lib('host_matches "$TYPED" "$HOST"', undefined, { TYPED: typed, HOST: host });
    expect(r.status === 0).toBe(ok);
  });
});

describe('no_reset_marked', () => {
  it('deploy/.no-reset があれば0', () => {
    expect(lib(`no_reset_marked "${root}"`).status).not.toBe(0);
    writeFileSync(join(root, '.no-reset'), '');
    expect(lib(`no_reset_marked "${root}"`).status).toBe(0);
  });
});

describe('fmt_kb（空きの大きさ）', () => {
  it.each([
    [0, '0 B'],
    [900, '922 KB'],
    [1_000_000, '1 GB'],
    [1_200_000_000, '1.2 TB'],
    [700_000_000, '717 GB'],
    [4_000_000_000, '4.1 TB'],
  ])('%d KBは %s', (kb, text) => {
    expect(lib(`fmt_kb ${kb}`).stdout.trim()).toBe(text);
  });
});

describe('df_available_kbとvolume_source', () => {
  it('df -Pの2行目の空きを出す', () => {
    const out = lib(
      'df_available_kb',
      'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 1000 100 900 10% /srv\n',
    );
    expect(out.stdout).toBe('900\n');
  });

  it('docker compose configの出力から、コンテナ内のパスに対応するホスト側のパスを出す', () => {
    const config = [
      'services:',
      '  reset:',
      '    volumes:',
      '      - type: bind',
      '        source: /srv/host-a',
      '        target: /var/lib/mirune/mirakc-a',
      '      - type: bind',
      '        source: /mnt/rings',
      '        target: /srv/mirune/ring',
      '      - type: bind',
      '        source: /mnt/archive',
      '        target: /srv/mirune/archive',
      '',
    ].join('\n');
    expect(lib('volume_source /srv/mirune/ring', config).stdout).toBe('/mnt/rings\n');
    expect(lib('volume_source /srv/mirune/archive', config).stdout).toBe('/mnt/archive\n');
    expect(lib('volume_source /srv/nothing', config).stdout).toBe('');
  });
});

describe('tailscale_dnsname', () => {
  it('tailscaleがなければ失敗する', () => {
    expect(lib('tailscale_dnsname').status).not.toBe(0);
  });

  it('status --jsonのDNSNameを、末尾のドットなしで出す', () => {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'tailscale'),
      '#!/bin/sh\necho \'{"Self":{"HostName":"vm","DNSName":"vm.example.ts.net."}}\'\n',
      { mode: 0o755 },
    );
    const r = spawnSync('sh', ['-c', `. "${libSh}"; tailscale_dnsname`], {
      encoding: 'utf8',
      env: { PATH: `${bin}:/usr/bin:/bin` },
    });
    expect(r.stdout).toBe('vm.example.ts.net');
  });
});
