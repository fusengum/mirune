import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeMachine, standardSets, type Machine } from './harness';

/*
 * 仮想マシンの中でのインストールで、仮想のUSBのコントローラーに接続したチューナーを警告する
 * （docs/design/tuner-pc-setup.md §6）。/sys は作り物で、USBのルートハブ（usbN）は本物と同じくPCIの機器の下へのリンク。
 */

let m: Machine;

afterEach(() => {
  m.cleanup();
});

const DEB = 'fake px4_drv deb\n';
const DEB_ENV = { INSTALL_PX4_DRV_SHA256: createHash('sha256').update(DEB).digest('hex') };
const WARNING = 'このマシンは仮想マシンで、USB接続のチューナー（PX-MLT8PE）が見つかりました';
const QEMU_XHCI = { vendor: '0x1b36', sub: '0x1af4' };
const QEMU_UHCI = { vendor: '0x8086', sub: '0x1af4' };
const REAL_XHCI = { vendor: '0x8086', sub: '0x1043' };

function machine(virt: 'kvm' | 'none' = 'kvm'): Machine {
  const mm = makeMachine({ nvidia: true, tailscale: true, lsusb: true, git: true });
  mkdirSync(join(mm.dev, 'dev', 'bus', 'usb'), { recursive: true });
  writeFileSync(
    join(mm.bin, 'systemd-detect-virt'),
    `#!/bin/sh\necho ${virt}\n[ ${virt} != none ]\n`,
  );
  chmodSync(join(mm.bin, 'systemd-detect-virt'), 0o755);
  return mm;
}

/** PX-MLT8PE（px4_drv）を、指定のPCIのUSBのコントローラーに接続する */
function mlt8(mm: Machine, controller = QEMU_XHCI) {
  const root = join(mm.sys, 'sys', 'devices', 'pci0000:00', '0000:00:05.0', 'usb1');
  const devices = join(mm.sys, 'sys', 'bus', 'usb', 'devices');
  mkdirSync(join(root, '1-1'), { recursive: true });
  mkdirSync(devices, { recursive: true });
  writeFileSync(join(root, '..', 'vendor'), `${controller.vendor}\n`);
  writeFileSync(join(root, '..', 'subsystem_vendor'), `${controller.sub}\n`);
  writeFileSync(join(root, '1-1', 'idVendor'), '0511\n');
  writeFileSync(join(root, '1-1', 'idProduct'), '0253\n');
  symlinkSync(root, join(devices, 'usb1'));
  symlinkSync(join(root, '1-1'), join(devices, '1-1'));
  mm.put(
    'modprobe-px4_drv',
    Array.from({ length: 8 }, (_, i) => `pxmlt8video${i} f4`).join('\n') + '\n',
  );
  mm.put('px4-drv.deb', DEB);
}

/** ドライバーを導入済みにする */
function nodes(mm: Machine) {
  for (let i = 0; i < 8; i++) {
    writeFileSync(join(mm.dev, 'dev', `pxmlt8video${i}`), '');
    mm.put(`major-pxmlt8video${i}`, 'f4\n');
  }
}

const local = (mm: Machine) => readFileSync(join(mm.deploy, 'compose.local.yml'), 'utf8');
const answers = (mm: Machine) =>
  readFileSync(join(mm.deploy, '.install-state', 'answers.env'), 'utf8');
const untouched = (mm: Machine) => {
  expect(mm.called(/px4-drv-dkms/)).toBe(false);
  expect(mm.called(/^modprobe px4_drv$/)).toBe(false);
  expect(mm.called(/^scan\.sh /)).toBe(false);
  expect(local(mm)).not.toContain('/dev/pxmlt8video');
};

describe('仮想マシンにUSBで接続したチューナー', () => {
  it('警告して、--yesでは使用せず、ドライバーの導入と局の検出をせずに、終了コード2', () => {
    m = machine();
    mlt8(m);
    const r = m.run(['--yes', ...standardSets(m)], '', DEB_ENV);
    expect(r.status).toBe(2);
    expect(r.out).toContain(WARNING);
    expect(r.out).toContain('ホストのアドレス');
    expect(r.out).not.toContain('チューナーのドライバー px4_drv');
    expect(answers(m)).toContain('LOCAL_TUNERS=no');
    untouched(m);
    // カードリーダーは渡す
    expect(local(m)).toContain('/dev/bus/usb');
  });

  it('ドライバーがすでにあっても、デバイスを渡さず、局の検出をしない', () => {
    m = machine();
    mlt8(m);
    nodes(m);
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(2);
    untouched(m);
  });

  it('LOCAL_TUNERS=yesを指定すると、警告を残して導入する', () => {
    m = machine();
    mlt8(m, QEMU_UHCI);
    const r = m.run(['--yes', ...standardSets(m, { LOCAL_TUNERS: 'yes' })], '', DEB_ENV);
    expect(r.status).toBe(2);
    expect(r.out).toContain(WARNING);
    expect(m.called(/^modprobe px4_drv$/)).toBe(true);
    expect(local(m)).toContain('/dev/pxmlt8video0');
  });

  it('対話で「使用する」を選択すると、ドライバーを導入し、質問は1回だけ', () => {
    m = machine();
    mlt8(m);
    // 1つ目がLOCAL_TUNERS。ほかは既定のまま
    const r = m.run(standardSets(m), `y\n${'\n'.repeat(20)}`, DEB_ENV);
    expect(r.out).toContain('仮想マシンでは推奨しません');
    expect(r.out.split('このマシンのチューナーを使用しますか？')).toHaveLength(2);
    expect(m.called(/^modprobe px4_drv$/)).toBe(true);
    expect(local(m)).toContain('/dev/pxmlt8video0');
  });

  it('使用する設定で導入した環境は、回答を変えず、毎回警告する', () => {
    m = machine();
    mlt8(m);
    nodes(m);
    m.run(['--yes', ...standardSets(m, { LOCAL_TUNERS: 'yes' })]);
    const r = m.run(['--yes', '--regenerate-compose']);
    expect(r.status).toBe(2);
    expect(r.out).toContain(WARNING);
    expect(local(m)).toContain('/dev/pxmlt8video0');
  });

  it('--checkでも警告し、何も変更しない', () => {
    m = machine();
    mlt8(m);
    const r = m.run(['--check']);
    expect(r.status).toBe(2);
    expect(r.out).toContain(WARNING);
    expect(r.out).not.toContain('チューナーのドライバー px4_drv');
    expect(m.called(/^modprobe/)).toBe(false);
  });

  it('systemd-detect-virtがなければ、DMIのメーカーで見分ける', () => {
    m = machine();
    mlt8(m);
    m.rm('../bin/systemd-detect-virt');
    mkdirSync(join(m.sys, 'sys', 'class', 'dmi', 'id'), { recursive: true });
    writeFileSync(join(m.sys, 'sys', 'class', 'dmi', 'id', 'sys_vendor'), 'QEMU\n');
    expect(m.run(['--check']).out).toContain(WARNING);
  });
});

describe('警告しない構成', () => {
  it('USBのコントローラーをPCIでVMに渡していれば、通常どおり', () => {
    m = machine();
    mlt8(m, REAL_XHCI);
    const r = m.run(['--yes', ...standardSets(m)], '', DEB_ENV);
    expect(r.out).not.toContain('このマシンは仮想マシンで');
    expect(m.called(/^modprobe px4_drv$/)).toBe(true);
    expect(local(m)).toContain('/dev/pxmlt8video0');
  });

  it('仮想マシンでなければ、通常どおり', () => {
    m = machine('none');
    mlt8(m);
    const r = m.run(['--yes', ...standardSets(m)], '', DEB_ENV);
    expect(r.out).not.toContain('このマシンは仮想マシンで');
    expect(local(m)).toContain('/dev/pxmlt8video0');
  });

  it('仮想マシンでも、PT3のみなら警告しない', () => {
    m = machine();
    const d = join(m.sys, 'sys', 'bus', 'pci', 'devices', '0000:03:00.0');
    mkdirSync(d, { recursive: true });
    for (const [name, value] of [
      ['vendor', '0x1172'],
      ['device', '0x4c15'],
      ['subsystem_vendor', '0xee8d'],
      ['subsystem_device', '0x0368'],
    ] as const) {
      writeFileSync(join(d, name), `${value}\n`);
    }
    const r = m.run(['--check']);
    expect(r.out).toContain('PT3');
    expect(r.out).not.toContain('このマシンは仮想マシンで');
  });
});
