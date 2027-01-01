import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { envValue, makeWslMachine, standard, standardSets, type Machine } from './harness';

/*
 * 録画のバックアップ（書き出し）用の置き場所（MIRUNE_EXPORT_ROOT。docs/design/export.md §2.1、§18）。
 * インストーラーが動作ユーザーの持ち主で作り、.envに書く。NASなどはこの下のフォルダーにマウントするので、
 * バインドの伝わり方の確かめにも入れ、アンインストールでは中を削除しない。
 */

let m: Machine;

afterEach(() => {
  m.cleanup();
});

/** 置き場所が、指定のmountinfoでshared（下のマウントを伝えられる）に見えるようにする */
function sharedMounts(machine: Machine, pid: 'self' | '1', mounts: string[]): void {
  mkdirSync(join(machine.proc, 'proc', pid), { recursive: true });
  writeFileSync(join(machine.proc, 'proc', pid, 'mountinfo'), mounts.map((l) => `${l}\n`).join(''));
}

describe('録画のバックアップ用の置き場所（Linux）', () => {
  it('既定はデータの置き場所の下のexport。動作ユーザーの持ち主で作り、既定と同じでも.envに書く', () => {
    m = standard();
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    const dir = `${m.data}/export`;
    expect(m.called(new RegExp(`^sudo install -d -o 1000 -g 1000 -m 0755 ${dir}$`))).toBe(true);
    expect(existsSync(dir)).toBe(true);
    expect(envValue(m, 'MIRUNE_EXPORT_ROOT')).toBe(dir);
    expect(r.out).toContain(`録画のバックアップ用  ${dir}`);
  });

  it('--set EXPORT_ROOTで場所を変えられ、2回目の実行は前の場所のまま', () => {
    m = standard();
    const dir = `${m.hdd}/mirune-export`;
    expect(m.run(['--yes', ...standardSets(m, { EXPORT_ROOT: dir })]).status).toBe(0);
    expect(envValue(m, 'MIRUNE_EXPORT_ROOT')).toBe(dir);
    expect(existsSync(dir)).toBe(true);
    // 2回目は指定しなくても前の場所（/etc/fstab のマウントの行が前の場所を指しているため）
    const again = m.run(['--yes', ...standardSets(m)]);
    expect(again.status).toBe(0);
    expect(envValue(m, 'MIRUNE_EXPORT_ROOT')).toBe(dir);
  });

  it('場所の形が正しくなければ止まる', () => {
    m = standard();
    const r = m.run(['--yes', ...standardSets(m, { EXPORT_ROOT: 'relative/export' })]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('EXPORT_ROOTの指定が正しくありません');
  });

  it('置き場所のマウントがprivateなら、ほかの置き場所がsharedでもrslaveの鍵を書かない', () => {
    m = standard();
    const dir = join(m.root, 'private-export');
    sharedMounts(m, 'self', [
      '22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/vda1 rw',
      `40 22 8:17 / ${m.hdd} rw,relatime shared:7 - ext4 /dev/sdb1 rw`,
      `41 22 8:33 / ${dir} rw,relatime - ext4 /dev/sdc1 rw`,
    ]);
    expect(m.run(['--yes', ...standardSets(m, { EXPORT_ROOT: `${dir}/mirune` })]).status).toBe(0);
    expect(envValue(m, 'MIRUNE_BIND_PROPAGATION')).toBeUndefined();
  });
});

describe('録画のバックアップ用の置き場所（Windows（WSL2））', () => {
  it('distroの中に動作ユーザーの持ち主で作り、.envに書く。Dockerの側がprivateならrslaveの鍵を書かない', () => {
    m = makeWslMachine();
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    const dir = `${m.data}/export`;
    expect(m.called(new RegExp(`install -d -o 1000 -g 1000 -m 0755 ${dir}$`))).toBe(true);
    expect(envValue(m, 'MIRUNE_EXPORT_ROOT')).toBe(dir);
    expect(envValue(m, 'MIRUNE_BIND_PROPAGATION')).toBeUndefined();
  });

  it('伝わり方は、セッションではなくDockerを動かす側（pid 1）のマウントで決める', () => {
    // セッションの側がsharedでも、pid 1の側がprivateなら書かない
    m = makeWslMachine();
    sharedMounts(m, 'self', [
      '22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sdd rw',
      `40 22 8:17 / ${m.hdd} rw,relatime shared:7 - ext4 /dev/sdg1 rw`,
    ]);
    expect(m.run(['--yes', ...standardSets(m)]).status).toBe(0);
    expect(envValue(m, 'MIRUNE_BIND_PROPAGATION')).toBeUndefined();
    m.cleanup();

    m = makeWslMachine();
    sharedMounts(m, '1', [
      '22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sdd rw',
      `40 22 8:17 / ${m.hdd} rw,relatime shared:7 - ext4 /dev/sdg1 rw`,
    ]);
    expect(m.run(['--yes', ...standardSets(m)]).status).toBe(0);
    expect(envValue(m, 'MIRUNE_BIND_PROPAGATION')).toBe('rslave');
  });

  it('置き場所そのものをWindowsのドライブの上にすると止まる', () => {
    m = makeWslMachine();
    const r = m.run(['--yes', ...standardSets(m, { EXPORT_ROOT: '/mnt/e/mirune-export' })]);
    expect(r.status).toBe(1);
    expect(r.out).toContain(
      '録画のバックアップ用の置き場所（/mnt/e/mirune-export）がWindowsのドライブの上です',
    );
    expect(r.out).toContain('docs/runbook/export.md');
  });
});

describe('アンインストール', () => {
  it('録画のバックアップ用の置き場所の中（マウントしたNASなど）は削除しない', () => {
    m = standard();
    expect(m.run(['--yes', ...standardSets(m)]).status).toBe(0);
    const nas = join(m.data, 'export', 'nas-smb');
    mkdirSync(nas, { recursive: true });
    writeFileSync(join(nas, 'recording.ts'), 'x');
    m.put('mirune-names', '');
    m.put('mirune-containers', '');
    m.put('all-containers', '');
    m.put('images', '');
    const r = m.uninstall(['--yes']);
    expect(r.out).toContain(`録画のバックアップ用の置き場所（${m.data}/export）`);
    expect(existsSync(join(nas, 'recording.ts'))).toBe(true);
    // 設定と作業データのほかのものは削除する
    expect(existsSync(join(m.data, 'mirakc-a'))).toBe(false);
  });
});
