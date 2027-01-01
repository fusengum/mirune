import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeMachine, standardSets, type Machine } from './harness';

/*
 * このマシンにつないだチューナーを、ドライバーがなくてもPCIとUSBのIDで見つけ、確かめてからドライバーを入れる
 * （docs/design/installer.md §20）。/sys は作り物（sys/sys/bus/…）、modprobeは作り物で、modprobe-<名前>に書いた
 * デバイスを /dev に作る。px4_drvの配布物は作り物（px4-drv.deb）で、SHA-256はINSTALL_PX4_DRV_SHA256で合わせる。
 */

let m: Machine;

afterEach(() => {
  m.cleanup();
});

const KERNEL = '6.8.0-45-generic';
const DEB = 'fake px4_drv deb\n';
const DEB_SHA = createHash('sha256').update(DEB).digest('hex');

function machine(): Machine {
  const mm = makeMachine({ nvidia: true, tailscale: true, lsusb: true, git: true });
  mkdirSync(join(mm.dev, 'dev', 'bus', 'usb'), { recursive: true });
  return mm;
}

function pci(
  mm: Machine,
  slot: string,
  ids: { vendor: string; device: string; sub?: [string, string] },
) {
  const d = join(mm.sys, 'sys', 'bus', 'pci', 'devices', slot);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'vendor'), `${ids.vendor}\n`);
  writeFileSync(join(d, 'device'), `${ids.device}\n`);
  if (ids.sub) {
    writeFileSync(join(d, 'subsystem_vendor'), `${ids.sub[0]}\n`);
    writeFileSync(join(d, 'subsystem_device'), `${ids.sub[1]}\n`);
  }
}

function usb(mm: Machine, port: string, vid: string, pid: string) {
  const d = join(mm.sys, 'sys', 'bus', 'usb', 'devices', port);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'idVendor'), `${vid}\n`);
  writeFileSync(join(d, 'idProduct'), `${pid}\n`);
}

function pt3(mm: Machine) {
  pci(mm, '0000:03:00.0', { vendor: '0x1172', device: '0x4c15', sub: ['0xee8d', '0x0368'] });
}

/** PX-MLT8PE（px4_drv）。modprobe px4_drvで /dev/pxmlt8video0〜7（メジャー番号0xf4）ができる */
function mlt8(mm: Machine) {
  usb(mm, '1-1', '0511', '0253');
  mm.put(
    'modprobe-px4_drv',
    Array.from({ length: 8 }, (_, i) => `pxmlt8video${i} f4`).join('\n') + '\n',
  );
  mm.put('px4-drv.deb', DEB);
}

const local = (mm: Machine) => readFileSync(join(mm.deploy, 'compose.local.yml'), 'utf8');

describe('px4_drv（PX系など）', () => {
  it('ドライバーのないPX-MLT8PEを見つけ、px4_drvを取得して確かめ、DKMSで導入して読み込み、実行し直してデバイスを渡す', () => {
    m = machine();
    mlt8(m);
    const r = m.run(['--yes', ...standardSets(m)], '', { INSTALL_PX4_DRV_SHA256: DEB_SHA });
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain('チューナーの機器：PX-MLT8PE');
    expect(r.out).toContain('チューナーのドライバー px4_drv 0.7.1');
    expect(
      m.called(
        /^curl -fsSL -o \S+ https:\/\/github\.com\/tsukumijima\/px4_drv\/releases\/download\/v0\.7\.1\/px4-drv-dkms_0\.7\.1_all\.deb$/,
      ),
    ).toBe(true);
    expect(m.called(new RegExp(`^apt-get install -y dkms linux-headers-${KERNEL}$`))).toBe(true);
    expect(m.called(/^apt-get install -y \S+\.deb$/)).toBe(true);
    expect(m.called(/^modprobe px4_drv$/)).toBe(true);
    // 読み込む前に、チューナーごとのバッファを増やす設定を置く
    expect(readFileSync(join(m.fsroot, 'etc/modprobe.d/px4_drv.conf'), 'utf8')).toContain(
      'options px4_drv tsdev_max_packets=11155',
    );
    // DKMSと見出しのファイルを導入してから、ドライバーのdebを導入する
    const calls = m.calls();
    expect(calls.findIndex((l) => l.startsWith('apt-get install -y dkms'))).toBeLessThan(
      calls.findIndex((l) => /^apt-get install -y \S+\.deb$/.test(l)),
    );
    // 実行し直したあとは、デバイスがあるので入れない。8本をmirakc-aとmirakc-bに渡す
    expect(r.out).toContain('前提の確認から、インストーラーを再実行します');
    expect(calls.filter((l) => l.startsWith('modprobe px4_drv')).length).toBe(1);
    expect(
      local(m)
        .split('\n')
        .filter((l) => l.includes('/dev/pxmlt8video')),
    ).toHaveLength(16);
  });

  it('取得したものがSHA-256と違えば、入れずに停止する', () => {
    m = machine();
    mlt8(m);
    const r = m.run(['--yes', ...standardSets(m)], '', { INSTALL_PX4_DRV_SHA256: '0'.repeat(64) });
    expect(r.status).toBe(1);
    expect(r.out).toContain('SHA-256が、想定の値と異なります');
    expect(m.called(/^apt-get install -y \S+\.deb$/)).toBe(false);
    expect(m.called(/^modprobe px4_drv$/)).toBe(false);
  });

  it('入れないと答えたら、警告して、実行し直さずに最後まで進む', () => {
    m = machine();
    mlt8(m);
    const r = m.run(['--yes', ...standardSets(m), '--set', 'INSTALL_TUNER_DRIVER=no']);
    expect(r.status).toBe(2);
    expect(r.out).toContain('チューナーのドライバーを導入せずに進めます');
    expect(r.out).not.toContain('再実行します');
    expect(m.called(/px4-drv-dkms/)).toBe(false);
    expect(local(m)).not.toContain('/dev/pxmlt8video');
  });

  it('読み込んでもデバイスができなければ、停止せずに、再起動して再作成する案内を出す', () => {
    m = machine();
    mlt8(m);
    m.rm('modprobe-px4_drv');
    const r = m.run(['--yes', ...standardSets(m)], '', { INSTALL_PX4_DRV_SHA256: DEB_SHA });
    expect(r.status).toBe(2);
    expect(r.out).toContain('チューナーのデバイスが、まだ見つかりません');
    expect(m.calls().filter((l) => l.startsWith('modprobe px4_drv')).length).toBe(1);
  });

  it('デバイスがあれば（px4_drvが入っている）、何も入れない', () => {
    m = machine();
    usb(m, '1-1', '0511', '083f');
    for (let i = 0; i < 4; i++) {
      writeFileSync(join(m.dev, 'dev', `px4video${i}`), '');
      m.put(`major-px4video${i}`, 'f4\n');
    }
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.out).toContain('チューナーの機器：PX-W3U4');
    expect(r.out).not.toContain('チューナーのドライバー px4_drv');
    expect(m.called(/px4-drv-dkms/)).toBe(false);
  });

  it('--dry-runでは、導入するときのコマンドを示すだけ', () => {
    m = machine();
    mlt8(m);
    const r = m.run(['--dry-run', '--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    expect(r.out).toContain('px4_drv 0.7.1 の取得');
    expect(m.called(/px4-drv-dkms/)).toBe(false);
    expect(m.called(/^modprobe/)).toBe(false);
  });
});

describe('PT1・PT2・PT3（Linuxのドライバー）', () => {
  it('UbuntuでPT3のドライバーがこのカーネルになければ、linux-modules-extraを導入してearth_pt3を読み込む', () => {
    m = machine();
    pt3(m);
    mkdirSync(join(m.dev, 'dev', 'dvb'), { recursive: true });
    m.put(
      'modprobe-earth_pt3',
      'dvb/adapter0 d4\ndvb/adapter1 d4\ndvb/adapter2 d4\ndvb/adapter3 d4\n',
    );
    const r = m.run(['--yes', ...standardSets(m)]);
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain('チューナーの機器：PT3');
    expect(r.out).toContain('チューナーのドライバー earth_pt3');
    expect(m.called(new RegExp(`^apt-get install -y linux-modules-extra-${KERNEL}$`))).toBe(true);
    expect(m.called(/^modprobe earth_pt3$/)).toBe(true);
    // 実行し直したあとはDVBのデバイスがあり、/dev/dvbを渡す
    expect(local(m)).toContain('/dev/dvb:/dev/dvb');
  });

  it('このカーネルにモジュールがあれば、パッケージは入れずに読み込むだけ', () => {
    m = machine();
    pt3(m);
    m.put('modinfo-earth_pt3', '');
    m.run(['--yes', ...standardSets(m)]);
    expect(m.called(/linux-modules-extra/)).toBe(false);
    expect(m.called(/^modprobe earth_pt3$/)).toBe(true);
  });

  it('PT1・PT2はearth_pt1。DVBのデバイスがあれば何も入れない', () => {
    m = machine();
    pci(m, '0000:04:00.0', { vendor: '0x10ee', device: '0x222a' });
    mkdirSync(join(m.dev, 'dev', 'dvb', 'adapter0'), { recursive: true });
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.out).toContain('チューナーの機器：PT2');
    expect(r.out).not.toContain('チューナーのドライバー');
    expect(m.called(/^modprobe earth_pt1$/)).toBe(false);
  });

  it('サブシステムのIDが違うAlteraの機器は、PT3とみなさない', () => {
    m = machine();
    pci(m, '0000:03:00.0', { vendor: '0x1172', device: '0x4c15', sub: ['0x1172', '0x0001'] });
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.out).not.toContain('チューナーの機器');
    expect(m.called(/^modprobe earth_pt3$/)).toBe(false);
  });

  it('Debianでカーネルにドライバーがなければ、手順書を示して停止する', () => {
    m = machine();
    m.put('os-release', 'ID=debian\nVERSION_ID="12"\nVERSION_CODENAME=bookworm\n');
    pt3(m);
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('チューナーのドライバー（earth_pt3）がありません');
    expect(m.called(/linux-modules-extra/)).toBe(false);
  });
});
