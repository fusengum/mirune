import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { repoRoot, testShell } from './harness';

/*
 * Windows版のインストーラーがdistroの中で動かす下ごしらえ（deploy/windows/distro/prepare.sh）。
 * パッケージを入れる手順（base、docker、toolkit）はこの試験の対象外。ここでは、ファイルを書き換える手順
 * （/etc/wsl.conf、/etc/fstab、sudoers）をPREPARE_ROOTの下で流し、ほかの行を壊さないことと、
 * 2回目に何も変えないことを確かめる。
 */

const script = join(repoRoot, 'deploy', 'windows', 'distro', 'prepare.sh');
let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mirune-prepare-')));
  mkdirSync(join(root, 'etc'), { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function run(...args: string[]) {
  const r = spawnSync(testShell(), [script, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', PREPARE_ROOT: root },
  });
  return { status: r.status, out: r.stdout + r.stderr };
}

const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

describe('/etc/wsl.conf', () => {
  it('ない状態から、systemdと既定のユーザーを書く。2回目は何も変えない', () => {
    let r = run('wslconf', 'ubuntu');
    expect(r.status).toBe(0);
    expect(r.out).toContain('changed=wsl.conf');
    expect(r.out.trim().endsWith('result=ok')).toBe(true);
    expect(read('etc/wsl.conf')).toBe('[boot]\nsystemd=true\n\n[user]\ndefault=ubuntu\n');
    r = run('wslconf', 'ubuntu');
    expect(r.out).not.toContain('changed=');
  });

  it('ほかの項目と注釈は残し、違う値のみを直す', () => {
    writeFileSync(
      join(root, 'etc', 'wsl.conf'),
      '# 手動で書いた注釈\n[boot]\nsystemd = false\ncommand = echo hi\n\n[network]\nhostname = box\n',
    );
    const r = run('wslconf', 'mirune');
    expect(r.out).toContain('changed=wsl.conf');
    expect(read('etc/wsl.conf')).toBe(
      '# 手動で書いた注釈\n[boot]\nsystemd=true\ncommand = echo hi\n\n[network]\nhostname = box\n\n[user]\ndefault=mirune\n',
    );
  });

  it('ユーザー名の形が正しくなければ止まる', () => {
    const r = run('wslconf', 'Bad Name');
    expect(r.status).toBe(1);
    expect(r.out).toContain('result=error');
    expect(r.out).toContain('ユーザー名の形が正しくありません');
  });
});

describe('/etc/fstab', () => {
  it('ラベルでマウントする行を1回のみ足し、マウント先を作る', () => {
    writeFileSync(join(root, 'etc', 'fstab'), 'LABEL=cloudimg-rootfs / ext4 defaults 0 1\n');
    let r = run('fstab', 'mirune-try-hdd', '/srv/mirune-try-hdd');
    expect(r.status).toBe(0);
    expect(r.out).toContain('changed=fstab');
    r = run('fstab', 'mirune-try-hdd', '/srv/mirune-try-hdd');
    expect(r.out).not.toContain('changed=');
    expect(read('etc/fstab')).toBe(
      'LABEL=cloudimg-rootfs / ext4 defaults 0 1\nLABEL=mirune-try-hdd /srv/mirune-try-hdd ext4 defaults,nofail 0 2\n',
    );
    expect(spawnSync('test', ['-d', join(root, 'srv', 'mirune-try-hdd')]).status).toBe(0);
  });

  it('ラベルとマウント先の形が正しくなければ止まる', () => {
    expect(run('fstab', 'a-label-that-is-too-long', '/srv/x').out).toContain(
      'ラベルの形が正しくありません',
    );
    expect(run('fstab', 'mirune-hdd', '/var/lib/x').out).toContain(
      'マウント先の形が正しくありません',
    );
  });
});

describe('録画用のディスクの追加（slot・mount-now）', () => {
  const base = '/srv/mirune-hdd/mirune/archive';

  it('fstabにも中身のあるディレクトリにもない最初のdiskNと、ラベルを出す（何も変えない）', () => {
    const fstab = `LABEL=mirune-hdd /srv/mirune-hdd ext4 defaults,nofail 0 2\nLABEL=mirune-a2 ${base}/disk2 ext4 defaults,nofail 0 2\n`;
    writeFileSync(join(root, 'etc', 'fstab'), fstab);
    mkdirSync(join(root, base.slice(1), 'disk3'), { recursive: true });
    writeFileSync(join(root, base.slice(1), 'disk3', 'leftover'), '');
    mkdirSync(join(root, base.slice(1), 'disk4'), { recursive: true });
    const r = run('slot', base, 'mirune-a');
    expect(r.status).toBe(0);
    expect(r.out).toContain('slot=disk4');
    expect(r.out).toContain('label=mirune-a4');
    expect(read('etc/fstab')).toBe(fstab);
  });

  it('根とラベルの形が正しくなければ止まる', () => {
    expect(run('slot', '/var/lib/x', 'mirune-a').out).toContain('マウント先の形が正しくありません');
    expect(run('slot', '/srv/../etc', 'mirune-a').out).toContain(
      'マウント先の形が正しくありません',
    );
    expect(run('slot', base, 'a-head-too-long-x').out).toContain('ラベルの形が正しくありません');
  });

  it('mount-nowは、fstabの行があるマウント先のみ受け付け、持ち主を.envの動作ユーザーにする', () => {
    const mp = `${base}/disk2`;
    writeFileSync(join(root, 'etc', 'fstab'), `LABEL=mirune-a2 ${mp} ext4 defaults,nofail 0 2\n`);
    expect(run('mount-now', `${base}/disk3`, 'ubuntu').out).toContain('の行がありません');
    expect(run('mount-now', mp, 'Bad User').out).toContain('ユーザー名の形が正しくありません');
    mkdirSync(join(root, mp.slice(1)), { recursive: true });
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    const deploy = join(root, 'home', 'nouser-x', 'mirune', 'deploy');
    mkdirSync(deploy, { recursive: true });
    writeFileSync(join(deploy, '.env'), `MIRUNE_UID=${uid}\nMIRUNE_GID=${gid}\n`);
    let r = run('mount-now', mp, 'nouser-x');
    expect(r.status).toBe(0);
    expect(r.out).toContain('propagation=no');
    writeFileSync(
      join(deploy, '.env'),
      `MIRUNE_UID=${uid}\nMIRUNE_GID=${gid}\nMIRUNE_BIND_PROPAGATION=rslave\n`,
    );
    r = run('mount-now', mp, 'nouser-x');
    expect(r.out).toContain('propagation=yes');
    expect(r.out.trim().endsWith('result=ok')).toBe(true);
  });
});

describe('ディスクの初期化の守り', () => {
  it('デバイスの形が違えば、何もせずに止まる', () => {
    for (const dev of ['/dev/sda1', '/dev/nvme0n1', 'sdb', '/dev/sdb;rm']) {
      const r = run('format', dev, 'mirune-hdd');
      expect(r.status).toBe(1);
      expect(r.out).toContain('デバイスの形が正しくありません');
    }
  });
});

describe('sudoの一時的な許可', () => {
  it('インストーラーの実行の間のみ置き、終わったら削除する', () => {
    let r = run('sudo-on', 'ubuntu');
    expect(r.status).toBe(0);
    expect(read('etc/sudoers.d/mirune-install')).toContain('ubuntu ALL=(ALL) NOPASSWD: ALL');
    r = run('sudo-off');
    expect(r.status).toBe(0);
    expect(spawnSync('test', ['-e', join(root, 'etc', 'sudoers.d', 'mirune-install')]).status).toBe(
      1,
    );
  });

  it('知らない指示は止まる', () => {
    const r = run('format-everything');
    expect(r.status).toBe(1);
    expect(r.out).toContain('知らない指示です');
  });
});

describe('Windows側のファイルの記録と更新（docs/design/release-update.md §11）', () => {
  let distro: string;
  let win: string;

  const put = (base: string, rel: string, body: string) => {
    mkdirSync(dirname(join(base, rel)), { recursive: true });
    writeFileSync(join(base, rel), body);
  };

  const tree = (base: string, version: string) => {
    put(base, 'package.json', `{\n  "version": "${version}"\n}\n`);
    put(base, 'deploy/windows/bootstrap.ps1', `# ${version}\r\n`);
  };

  beforeEach(() => {
    distro = join(root, 'home', 'mirune');
    win = join(root, 'win');
    tree(distro, '0.12.0');
    tree(win, '0.11.0');
    mkdirSync(join(distro, 'deploy', 'update'), { recursive: true });
    copyFileSync(join(repoRoot, 'deploy/update/lib.sh'), join(distro, 'deploy/update/lib.sh'));
    put(root, 'bin/getent', `#!/bin/sh\necho 'u:x:1:1::${join(root, 'home')}:/bin/sh'\n`);
    chmodSync(join(root, 'bin', 'getent'), 0o755);
  });

  const prepare = (cmd: string) => {
    const r = spawnSync(testShell(), [script, cmd, win, 'mirune'], {
      encoding: 'utf8',
      env: { PATH: `${join(root, 'bin')}:${process.env.PATH ?? '/usr/bin:/bin'}` },
    });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  const hashFile = () => readFileSync(join(distro, 'deploy/windows-state/host-hash'), 'utf8');
  const fingerprint = (base: string) =>
    spawnSync(
      testShell(),
      [
        '-c',
        `. "${join(repoRoot, 'deploy/update/lib.sh')}"; paths_fingerprint "$1" deploy/windows`,
        'sh',
        base,
      ],
      { encoding: 'utf8' },
    ).stdout.trim();

  it('windows-stateは、Windows側のファイルの指紋と版を書く', () => {
    const r = prepare('windows-state');
    expect(r.out).toContain('result=ok');
    expect(hashFile()).toBe(`hash=${fingerprint(win)}\nversion=0.11.0-dev\n`);
  });

  it('windows-updateは、Linuxの環境の中のファイルを写し、ないファイルを削除する', () => {
    put(win, 'deploy/windows/old.ps1', 'old');
    put(distro, 'deploy/windows/tasks/mirune-boot.ps1', 'boot');
    const r = prepare('windows-update');
    expect(r.out).toContain('result=ok');
    expect(existsSync(join(win, 'deploy/windows/old.ps1'))).toBe(false);
    expect(readFileSync(join(win, 'deploy/windows/tasks/mirune-boot.ps1'), 'utf8')).toBe('boot');
    expect(hashFile()).toBe(`hash=${fingerprint(distro)}\nversion=0.12.0-dev\n`);
  });

  it('Windows側のほうが新しければ写さない', () => {
    tree(win, '0.13.0');
    const r = prepare('windows-update');
    expect(r.status).toBe(1);
    expect(r.out).toContain('先にLinuxの環境の中のMiruneを更新してください');
    expect(readFileSync(join(win, 'deploy/windows/bootstrap.ps1'), 'utf8')).toBe('# 0.13.0\r\n');
  });
});
