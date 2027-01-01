/**
 * チューナーPCのモード（install.sh --tuner-pc、tuner-pc.sh）の流れ。/sysとdocker、Proxmoxの道具（pct、pveam、pvesm、pvesh）、
 * systemd-detect-virtは作り物で、局の検出のscan.shと設定の生成のconfig.shは本物を流す。作り物のpct execは、
 * pct pushで渡されたtuner-pc.shを、作り物のLXCの中として実際に流す。
 *
 * @see docs/design/tuner-pc-setup.md §12
 * @module
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeMachine, testShell, type Machine, type Options } from './harness';

let m: Machine;
afterEach(() => {
  m.cleanup();
});

const DEB = 'fake px4_drv deb\n';
const ENV = { INSTALL_PX4_DRV_SHA256: createHash('sha256').update(DEB).digest('hex') };
const MLT8_TUNERS = [
  'Available ISDB-T tuners:',
  'Available ISDB-S tuners:',
  'Available ISDB-T/ISDB-S multi tuners:',
  ...Array.from({ length: 8 }, (_, i) => `  [Chardev] PLEX PX-MLT8PE (/dev/pxmlt8video${i}) `),
  '',
].join('\n');

function tool(mm: Machine, name: string, text: string) {
  writeFileSync(join(mm.bin, name), `#!/bin/sh\n${text}\n`);
  chmodSync(join(mm.bin, name), 0o755);
}

function virt(mm: Machine, container: string, vm = 'none') {
  tool(
    mm,
    'systemd-detect-virt',
    `case "$1" in --container) v=${container} ;; *) v=${vm} ;; esac\necho $v\n[ $v != none ]`,
  );
}

/**
 * 188バイトのパケットを並べたMPEG-TS。映像のPID（0x0100）のパケットのうち、scrambled本を暗号のまま（scrambling_control=2）にする
 *
 * @param packets パケットの数
 * @param scrambled そのうち暗号のままの数
 * @returns MPEG-TSのバイト列
 */
function ts(packets: number, scrambled = 0): Buffer {
  const b = Buffer.alloc(188 * packets, 0xff);
  for (let i = 0; i < packets; i++) {
    b[i * 188] = 0x47;
    b[i * 188 + 1] = 0x01;
    b[i * 188 + 2] = 0x00;
    b[i * 188 + 3] = (i < scrambled ? 0x80 : 0x00) | 0x10;
  }
  return b;
}

/** 試験で答えるMiruneのアドレス */
const SERVER = '192.0.2.10';

/** B-CASのカードリーダー（インターフェースのクラス0b）をつなぐ */
function cardReader(mm: Machine) {
  const usb = join(mm.sys, 'sys', 'bus', 'usb', 'devices', '1-2:1.0');
  mkdirSync(usb, { recursive: true });
  writeFileSync(join(usb, 'bInterfaceClass'), '0b\n');
  mkdirSync(join(mm.dev, 'dev', 'bus', 'usb'), { recursive: true });
}

/** PX-MLT8PEとカードリーダーをつないだマシン。ドライバーは、modprobeするまでない。Miruneのアドレスは、指定がなければSERVERで答える */
function machine(opts: Options = {}): Machine {
  const mm = makeMachine(opts);
  const run = mm.tunerPc.bind(mm);
  mm.tunerPc = (args = [], input, env) =>
    run(
      args.includes('--uninstall') || args.some((a) => a.startsWith('MIRUNE_SERVER='))
        ? args
        : [...args, '--set', `MIRUNE_SERVER=${SERVER}`],
      input,
      env,
    );
  virt(mm, 'none');
  cardReader(mm);
  writeFileSync(join(mm.fake, 'stream.ts'), ts(100));
  const usb = join(mm.sys, 'sys', 'bus', 'usb', 'devices', '1-1');
  mkdirSync(usb, { recursive: true });
  writeFileSync(join(usb, 'idVendor'), '0511\n');
  writeFileSync(join(usb, 'idProduct'), '0253\n');
  mm.put(
    'modprobe-px4_drv',
    Array.from({ length: 8 }, (_, i) => `pxmlt8video${i} f4`).join('\n') + '\n',
  );
  mm.put('px4-drv.deb', DEB);
  mm.put('isdb-tuners.txt', MLT8_TUNERS);
  mm.put('api-tuners', JSON.stringify(Array.from({ length: 8 }, (_, index) => ({ index }))));
  mm.put('ip-addr.out', '2: eth0    inet 10.0.0.2/24 brd 10.0.0.255 scope global dynamic eth0\n');
  mm.put('ip-route.out', '192.0.2.1 via 10.0.0.1 dev eth0 src 10.0.0.2 uid 1000\n');
  return mm;
}

/** ドライバーを導入済みにする */
function nodes(mm: Machine) {
  for (let i = 0; i < 8; i++) {
    writeFileSync(join(mm.dev, 'dev', `pxmlt8video${i}`), '');
    mm.put(`major-pxmlt8video${i}`, 'f4\n');
  }
}

/** 一度用意して動作している状態にする */
function installed(mm: Machine) {
  nodes(mm);
  expect(mm.tunerPc(['--yes']).status).toBe(0);
  mm.put('tuner-container', 'tuner1\n');
  mm.put('layers', 'sha256:running\n');
  mm.put('calls.log', '');
}

const config = (mm: Machine) => join(mm.data, 'mirakc', 'current', 'config.yml');
const at = (mm: Machine, re: RegExp) => mm.calls().findIndex((l) => re.test(l));
const UP = /^docker compose up -d mirakc$/;

describe('UbuntuかDebianのマシン', () => {
  it('ドライバーの導入、ビルド、局の検出、起動、設定の生成、案内の順に進む', () => {
    m = machine();
    const r = m.tunerPc(['--yes'], '', ENV);
    expect(r.out).toContain('チューナーPCの用意が完了しました。');
    expect(r.status).toBe(0);
    const order = [
      /^apt-get install -y dkms linux-headers-6\.8\.0-45-generic$/,
      /^apt-get install -y linux-headers-generic$/,
      /^modprobe px4_drv$/,
      /^docker compose build mirakc$/,
      /^scan\.sh list$/,
      /^scan\.sh scan$/,
      /^nft -f /,
      UP,
      /^reload$/,
      /stream\?decode=1/,
    ].map((re) => at(m, re));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(m.called(/^pct /)).toBe(false);
    // docker composeに、チューナーPCの定義が渡る
    expect(readFileSync(join(m.fake, 'env.log'), 'utf8')).toContain(
      `COMPOSE_FILE=${join(m.deploy, 'tuner-pc', 'compose.yml')}:`,
    );
    expect(m.called(/channels\/GR\/27\/stream/)).toBe(true);
    const local = readFileSync(join(m.deploy, 'tuner-pc', 'compose.local.yml'), 'utf8');
    expect(local).toContain('      - /dev/pxmlt8video7:/dev/pxmlt8video7');
    // カードリーダーを渡し、復号する
    expect(local).toContain('      - /dev/bus/usb:/dev/bus/usb');
    expect(local).toContain("      - 'c 189:* rmw'");
    expect(local).not.toContain('PCSCD');
    expect(readFileSync(config(m), 'utf8')).toContain('decode-filter:');
    expect(r.out).toContain('放送を受信し、暗号を解除できました');
    expect(r.out).toContain(`接続できるのは、次のアドレスのみです：${SERVER}`);
    expect(readFileSync(config(m), 'utf8')).toContain(
      'mirune-tune /dev/pxmlt8video0 {{{channel_type}}}',
    );
    expect(r.out).toContain('アドレス：http://10.0.0.2:40772');
    expect(r.out).toContain('見つかったチューナー：8本　受信できる局：地デジ2、BS1');
    expect(r.out).toContain('DHCPで割り当てています');
  });

  it('2回目は、局の検出も設定の反映もせず、質問もしない', () => {
    m = machine();
    installed(m);
    m.put('ip-addr.out', '2: eth0    inet 10.0.0.2/24 scope global eth0\n');
    const r = m.tunerPc([]);
    expect(r.status).toBe(0);
    expect(r.out).not.toContain('よいですか');
    expect(r.out).not.toContain('反映しますか');
    expect(r.out).not.toContain('DHCP');
    expect(m.called(/^scan\.sh scan$|^reload$|compose stop/)).toBe(false);
    expect(m.called(/^scan\.sh list$/)).toBe(true);
  });

  it('Debianは、総称のパッケージがlinux-headers-amd64', () => {
    m = machine();
    m.put('os-release', 'ID=debian\nVERSION_ID="13"\nVERSION_CODENAME=trixie\n');
    expect(m.tunerPc(['--yes'], '', ENV).status).toBe(0);
    expect(m.called(/^apt-get install -y linux-headers-amd64$/)).toBe(true);
  });

  it('install.sh --tuner-pcから実行できる', () => {
    m = machine();
    nodes(m);
    const r = m.run(['--tuner-pc', '--check']);
    expect(r.out).toContain('--checkのため');
    expect(r.out).not.toContain('前提の確認の結果');
  });

  it('給電を指定すると、検出と受信コマンドに反映する', () => {
    m = machine();
    nodes(m);
    expect(m.tunerPc(['--yes', '--set', 'LNB_POWER=yes']).status).toBe(0);
    expect(m.called(/^docker compose .*run .*-e ISDB_LNB=1 .*scan\.sh scan$/)).toBe(true);
    expect(readFileSync(config(m), 'utf8')).toContain('mirune-tune --lnb /dev/pxmlt8video0');
  });

  it('--checkと--dry-runでは、何も作成しない', () => {
    m = machine();
    for (const option of ['--check', '--dry-run']) {
      const r = m.tunerPc([option]);
      expect(r.status).toBe(0);
    }
    expect(m.called(/^modprobe|^apt-get|compose (build|up|run)/)).toBe(false);
    expect(existsSync(join(m.deploy, '.install-state'))).toBe(false);
    expect(existsSync(join(m.deploy, 'tuner-pc', 'compose.local.yml'))).toBe(false);
  });
});

describe('復号と接続元の制限（docs/design/tuner-pc-decode.md）', () => {
  const nftFile = (mm: Machine) => join(mm.fsroot, 'etc', 'mirune-tuner', 'firewall.nft');
  const nftUnit = (mm: Machine) =>
    join(mm.fsroot, 'etc', 'systemd', 'system', 'mirune-tuner-firewall.service');

  it('Miruneのアドレスとこのマシンからのみ、40772に接続できる規則を置き、起動の前に読み込む', () => {
    m = machine();
    nodes(m);
    const r = m.tunerPc(['--yes', '--set', 'MIRUNE_SERVER=192.0.2.10,198.51.100.0/24']);
    expect(r.status).toBe(0);
    const rules = readFileSync(nftFile(m), 'utf8');
    expect(rules).toContain('table inet mirune_tuner {');
    expect(rules).toContain('tcp dport 40772 iif "lo" accept');
    expect(rules).toContain('tcp dport 40772 ip saddr { 192.0.2.10, 198.51.100.0/24 } accept');
    expect(rules).toContain('tcp dport 40772 drop');
    expect(readFileSync(nftUnit(m), 'utf8')).toContain(
      'ExecStart=/usr/sbin/nft -f /etc/mirune-tuner/firewall.nft',
    );
    expect(m.called(/^systemctl enable mirune-tuner-firewall\.service$/)).toBe(true);
    expect(at(m, /^nft -f /)).toBeLessThan(at(m, UP));
  });

  it('Miruneのアドレスがなければ、--yesでは停止する', () => {
    m = machine();
    nodes(m);
    const r = m.tunerPc(['--yes', '--set', 'MIRUNE_SERVER=']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('MIRUNE_SERVER');
    expect(m.called(UP)).toBe(false);
  });

  it('アドレスの形が正しくなければ停止する', () => {
    m = machine();
    nodes(m);
    const r = m.tunerPc(['--yes', '--set', 'MIRUNE_SERVER=mirune.local']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('MIRUNE_SERVERの指定が正しくありません');
  });

  it('2回目は、前回のアドレスを使い、規則が同じなら読み込み直さない', () => {
    m = machine();
    installed(m);
    const r = m.tunerPc([]);
    expect(r.status).toBe(0);
    expect(readFileSync(nftFile(m), 'utf8')).toContain(`ip saddr { ${SERVER} }`);
    expect(r.out).toContain('配置済みです');
    expect(m.called(/^nft -f /)).toBe(false);
  });

  it('nftablesがなければ、確認してから導入する', () => {
    m = machine();
    nodes(m);
    rmSync(join(m.bin, 'nft'));
    const r = m.tunerPc(['--yes']);
    expect(r.out).toContain('nftablesを導入します');
    expect(m.called(/^apt-get install -y nftables$/)).toBe(true);
  });

  it('nftablesの導入を断ると、用意しない', () => {
    m = machine();
    nodes(m);
    rmSync(join(m.bin, 'nft'));
    const r = m.tunerPc(['--yes', '--set', 'INSTALL_NFTABLES=no']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('復号した放送をLANのほかの機器が受信できてしまうため');
    expect(m.called(UP)).toBe(false);
  });

  it('カードリーダーがなければ停止する。CARD_READER=noなら、復号せずに用意する', () => {
    m = machine();
    nodes(m);
    rmSync(join(m.dev, 'dev', 'bus', 'usb'), { recursive: true });
    const stopped = m.tunerPc(['--yes']);
    expect(stopped.status).toBe(1);
    expect(stopped.out).toContain('B-CASのカードリーダーが見つかりません');
    expect(m.called(UP)).toBe(false);

    const r = m.tunerPc(['--yes', '--set', 'CARD_READER=no']);
    expect(r.status).toBe(2);
    expect(r.out).toContain('Miruneに登録しても録画できません');
    const local = readFileSync(join(m.deploy, 'tuner-pc', 'compose.local.yml'), 'utf8');
    expect(local).not.toContain('/dev/bus/usb');
    expect(local).toContain("PCSCD: '0'");
    expect(readFileSync(config(m), 'utf8')).not.toContain('decode-filter');
    expect(m.called(/stream\?decode=0/)).toBe(true);
  });

  it('コンテナの中でカードリーダーが見えなければ、ホストで渡すよう案内する', () => {
    m = machine();
    nodes(m);
    virt(m, 'lxc');
    rmSync(join(m.dev, 'dev', 'bus', 'usb'), { recursive: true });
    const r = m.tunerPc(['--yes']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('このコンテナに渡してください');
  });

  it('暗号が残れば、カードを確かめるよう警告する', () => {
    m = machine();
    nodes(m);
    writeFileSync(join(m.fake, 'stream.ts'), ts(100, 50));
    const r = m.tunerPc(['--yes']);
    expect(r.status).toBe(2);
    expect(r.out).toContain('B-CASカードがカードリーダーに挿入されているか確認してください');
  });

  it('受信できなければ、アンテナ線を確かめるよう警告する', () => {
    m = machine();
    nodes(m);
    writeFileSync(join(m.fake, 'stream.ts'), '');
    const r = m.tunerPc(['--yes']);
    expect(r.status).toBe(2);
    expect(r.out).toContain('アンテナ線の接続を確認してください');
  });

  it('削除すると、規則とサービスも外す', () => {
    m = machine();
    installed(m);
    const r = m.tunerPc(['--uninstall', '--yes']);
    expect(r.status).toBe(0);
    expect(m.called(/^systemctl disable mirune-tuner-firewall\.service$/)).toBe(true);
    expect(m.called(/^nft delete table inet mirune_tuner$/)).toBe(true);
    expect(existsSync(nftUnit(m))).toBe(false);
    expect(existsSync(nftFile(m))).toBe(false);
  });
});

describe('停止する環境', () => {
  const stops = (mm: Machine, message: string, args = ['--yes']) => {
    const r = mm.tunerPc(args, '', ENV);
    expect(r.status).toBe(1);
    expect(r.out).toContain(message);
    expect(mm.called(/compose up|^reload$/)).toBe(false);
  };

  it('Miruneが導入済みのマシン', () => {
    m = machine();
    writeFileSync(join(m.deploy, '.env'), '');
    stops(m, 'このマシンにはMiruneが導入されています');
  });

  it('コンテナの中でデバイスが見えなければ、ドライバーを導入しない', () => {
    m = machine();
    virt(m, 'lxc');
    stops(m, 'デバイスをこのコンテナに渡してください');
    expect(m.called(/px4-drv|^modprobe/)).toBe(false);
  });

  it('仮想マシンの仮想のUSBのコントローラー。ALLOW_USB_IN_VM=yesなら進む', () => {
    m = machine();
    virt(m, 'none', 'kvm');
    const root = join(m.sys, 'sys', 'bus', 'usb', 'devices', 'usb1');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, '..', 'vendor'), '0x1b36\n');
    stops(m, '受信の途中でドロップが発生し');
    expect(m.called(/^modprobe/)).toBe(false);
    const r = m.tunerPc(['--yes', '--set', 'ALLOW_USB_IN_VM=yes'], '', ENV);
    expect(r.status).toBe(2);
    expect(r.out).toContain('チューナーPCの用意が完了しました');
  });

  it('ポート40772が使用されている', () => {
    m = machine();
    m.put('ss.out', 'LISTEN 0 128 0.0.0.0:40772 0.0.0.0:* users:(("mirakurun",pid=1,fd=3))\n');
    stops(m, 'ポート40772は、すでにmirakurunが使用しています');
  });

  it('IPv4アドレスがグローバルアドレスのみ。コンテナの内部のアドレスは数えない', () => {
    m = machine();
    m.put(
      'ip-addr.out',
      '2: eth0    inet 198.51.100.7/24 scope global eth0\n3: docker0    inet 172.17.0.1/16 scope global docker0\n',
    );
    stops(m, 'グローバルアドレスのみです');
  });

  it('局が0件なら、設定を作成せず、起動しない', () => {
    m = machine();
    m.put('isdb-scan-mode', 'empty');
    stops(m, '受信できる局を検出できませんでした');
    expect(existsSync(config(m))).toBe(false);
  });

  it('局の検出に失敗したら、起動しない', () => {
    m = machine();
    m.put('isdb-scan-mode', 'fail');
    stops(m, '受信できる局を検出できませんでした');
  });
});

describe('動作しているチューナーPCでの再実行', () => {
  it('--rescan：--yesでは検出し直さない', () => {
    m = machine();
    installed(m);
    expect(m.tunerPc(['--yes', '--rescan']).status).toBe(0);
    expect(m.called(/^scan\.sh scan$|compose stop/)).toBe(false);
  });

  it('--rescan：中断することを示して質問し、停止してから検出して、起動し直す', () => {
    m = machine();
    installed(m);
    // 1つ目は給電の質問（いいえ）、2つ目が局の検出
    const r = m.tunerPc(['--rescan'], '\ny\n');
    expect(r.out).toContain('検出の間は受信が停止し、全録が中断します');
    expect(r.status).toBe(0);
    expect(at(m, /^docker compose stop mirakc$/)).toBeLessThan(at(m, /^scan\.sh scan$/));
    expect(at(m, /^scan\.sh scan$/)).toBeLessThan(at(m, UP));
  });

  it('--rescanの検出に失敗したら、受信を再開して停止する', () => {
    m = machine();
    installed(m);
    m.put('isdb-scan-mode', 'fail');
    const r = m.tunerPc(['--yes', '--rescan', '--set', 'SCAN_CHANNELS=yes']);
    expect(r.status).toBe(1);
    expect(at(m, UP)).toBeGreaterThan(at(m, /^scan\.sh scan$/));
  });

  it('イメージが変わったときは確認し、「いいえ」なら作り直さない', () => {
    m = machine();
    installed(m);
    m.put('layers', 'sha256:new\n');
    const r = m.tunerPc([], 'n\n');
    expect(r.out).toContain('約1分中断して、設定を反映しますか');
    expect(r.status).toBe(2);
    expect(m.called(UP)).toBe(false);
  });

  it('--yesでは作り直す', () => {
    m = machine();
    installed(m);
    m.put('layers', 'sha256:new\n');
    expect(m.tunerPc(['--yes']).status).toBe(0);
    expect(m.called(UP)).toBe(true);
  });
});

describe('更新の要否と取得元の記録（docs/design/release-update.md §10）', () => {
  const versionFile = (mm: Machine) => join(mm.data, 'mirakc', 'mirune', 'version.json');

  it('バージョンと指紋を置き、mirakcで配る定義を書く', () => {
    m = machine();
    installed(m);
    const v = JSON.parse(readFileSync(versionFile(m), 'utf8')) as Record<string, string>;
    expect(v.version).toBe('9.8.7-dev');
    expect(v.tunerPcHash).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(config(m), 'utf8')).toContain('    /mirune:\n');
  });

  it('配る定義がない環境の再実行は、中断を確認し、「いいえ」なら何も置き換えない', () => {
    m = machine();
    installed(m);
    writeFileSync(config(m), 'server:\n');
    rmSync(versionFile(m));
    const r = m.tunerPc([], 'n\n');
    expect(r.out).toContain('このマシンの局の全録が中断します');
    expect(r.status).toBe(2);
    expect(existsSync(versionFile(m))).toBe(false);
    expect(m.called(UP)).toBe(false);
  });

  it('成果物の目録（deploy/RELEASE）の取得元を、データの置き場に記録する', () => {
    m = machine();
    writeFileSync(
      join(m.deploy, 'RELEASE'),
      'version=9.8.7\nprovider=github\nrepo=owner/mirune\nbase_url=\n',
    );
    installed(m);
    expect(readFileSync(join(m.data, 'release.env'), 'utf8')).toBe(
      'MIRUNE_RELEASE_PROVIDER=github\nMIRUNE_RELEASE_REPO=owner/mirune\nMIRUNE_RELEASE_BASE_URL=\n',
    );
  });
});

describe('取得元の記録の権限（docs/design/release-update.md §10）', () => {
  const rel = (mm: Machine) => join(mm.data, 'release.env');
  const withRelease = (mm: Machine) => {
    writeFileSync(
      join(mm.deploy, 'RELEASE'),
      'version=9.8.7\nprovider=github\nrepo=owner/mirune\nbase_url=\n',
    );
  };

  it('600で作成し、実行した利用者の所有にする（その利用者が更新で読むため）', () => {
    m = machine();
    withRelease(m);
    nodes(m);
    expect(m.tunerPc(['--yes']).status).toBe(0);
    expect(statSync(rel(m)).mode & 0o777).toBe(0o600);
    expect(m.called(/^sudo chown 1000:1000 .*release\.env$/)).toBe(true);
  });

  it('644で作成された記録は、聞き直さずに600に直す', () => {
    m = machine();
    withRelease(m);
    installed(m);
    chmodSync(rel(m), 0o644);
    m.put('stat-release.env', '1000 1000 644\n');
    expect(m.tunerPc(['--yes']).status).toBe(0);
    expect(statSync(rel(m)).mode & 0o777).toBe(0o600);
  });

  it('sudoで実行したときは、sudoした利用者の所有にする', () => {
    m = machine();
    withRelease(m);
    nodes(m);
    m.put('uid', '0\n');
    expect(m.tunerPc(['--yes'], undefined, { SUDO_UID: '1001', SUDO_GID: '1002' }).status).toBe(0);
    expect(m.called(/^chown 1001:1002 .*release\.env$/)).toBe(true);
  });
});

describe('利用者が作成したLXCの中', () => {
  it('rootで、Dockerを導入してから受信の段を実行する', () => {
    m = machine({ docker: false });
    virt(m, 'lxc');
    nodes(m);
    m.put('uid', '0\n');
    m.put('os-release', 'ID=debian\nVERSION_ID="13"\nVERSION_CODENAME=trixie\n');
    const r = m.tunerPc(['--yes']);
    expect(r.status).toBe(0);
    expect(m.called(/^apt-get install -y docker-ce /)).toBe(true);
    expect(m.called(/^sudo |px4-drv|^modprobe/)).toBe(false);
  });
});

/** 作り物のpct。設定はfake/ct/、LXCの中のファイルはfake/ctroot/。execは、渡されたファイルを実際に流す */
const FAKE_PCT = `#!/bin/sh
echo "pct $*" >> "$FAKE/calls.log"
cmd=$1 id=$2
shift 2
conf=$FAKE/ct/$id.conf
R=$FAKE/ctroot
case "$cmd" in
  config) cat "$conf" 2>/dev/null || exit 2 ;;
  create)
    shift
    while [ $# -gt 1 ]; do echo "\${1#--}: $2" >> "$conf"; shift 2; done
    # /etc/pve/lxc/ の本物の設定（インストーラーがカードリーダーの行を書き足す）
    mkdir -p "$INSTALL_FS_ROOT/etc/pve/lxc"
    printf 'hostname: mirune-tuner\n\n[before-update]\nhostname: mirune-tuner\n' > "$INSTALL_FS_ROOT/etc/pve/lxc/$id.conf"
    echo stopped > "$FAKE/ct/$id.status" ;;
  set)
    while [ $# -gt 1 ]; do
      if [ "$1" = --delete ]; then
        for k in $(echo "$2" | tr , ' '); do sed "/^$k:/d" "$conf" > "$conf.new"; mv "$conf.new" "$conf"; done
      else
        echo "\${1#--}: $2" >> "$conf"
      fi
      shift 2
    done ;;
  start | reboot) echo running > "$FAKE/ct/$id.status" ;;
  stop) echo stopped > "$FAKE/ct/$id.status" ;;
  destroy) rm "$conf" "$FAKE/ct/$id.status" "$INSTALL_FS_ROOT/etc/pve/lxc/$id.conf" ;;
  status) echo "status: $(cat "$FAKE/ct/$id.status")" ;;
  push) mkdir -p "$R/tmp"; cp "$1" "$R$2" ;;
  exec)
    shift
    if [ "$1" = ip ]; then echo '2: eth0    inet 192.0.2.20/24 scope global eth0'; exit 0; fi
    if [ "$1" = true ]; then exit 0; fi
    # LXCの中のデバイスの番号。ct-major-<名前>がなければホストと同じ
    if [ "$1" = stat ]; then n=$(basename "$4"); [ -f "$FAKE/ct-major-$n" ] && n="ct-major-$n" || n="major-$n"; echo "$(cat "$FAKE/$n"):0"; exit 0; fi
    if [ "$1" = su ]; then [ -f "$FAKE/ct-no-dns" ] && exit 2; exit 0; fi
    n=$#
    for a; do set -- "$@" "$(printf '%s' "$a" | sed "s#/opt/mirune-tuner#$R/opt/mirune-tuner#g; s#/tmp/mirune-tuner#$R/tmp/mirune-tuner#g")"; done
    shift $n
    shift
    data=$R/var/lib/mirune-tuner
    PATH="$FAKE/ctbin:$PATH" INSTALL_FS_ROOT="$R" MIRUNE_TUNER_DATA_DIR="$data" FAKE_STATE_DIR="$data/mirakc" \\
      FAKE_CONFIG_SH="$R/opt/mirune-tuner/deploy/tuner-pc/config.sh" /bin/sh "$@" ;;
esac
`;

const PVE_KERNEL = '6.14.11-4-pve';
const CT = 101;

/** PX-MLT8PEをつないだProxmoxのホスト */
function proxmox(): Machine {
  const mm = machine();
  mm.put('uid', '0\n');
  mm.put('uname-r', `${PVE_KERNEL}\n`);
  mm.put('os-release', 'ID=debian\nVERSION_ID="13"\nVERSION_CODENAME=trixie\n');
  mm.put(
    'ip-link.out',
    '3: vmbr0: <BROADCAST,UP> mtu 1500\n9: fwbr100i0: <BROADCAST,UP> mtu 1500\n',
  );
  mkdirSync(join(mm.fsroot, 'etc', 'pve'), { recursive: true });
  writeFileSync(
    join(mm.fsroot, 'etc', 'resolv.conf'),
    'search example.test\nnameserver 2001:db8::1\nnameserver 192.0.2.53\n',
  );
  mkdirSync(join(mm.fake, 'ct'));
  mkdirSync(join(mm.fake, 'ctbin'));
  writeFileSync(join(mm.fake, 'ctbin', 'systemd-detect-virt'), '#!/bin/sh\necho lxc\n', {
    mode: 0o755,
  });
  tool(mm, 'pveversion', 'echo pve-manager/9.1');
  writeFileSync(join(mm.bin, 'pct'), FAKE_PCT, { mode: 0o755 });
  tool(
    mm,
    'pvesm',
    `echo 'Name Type Status Total Used Available %'
case "$3" in
  vztmpl) echo 'local dir active 100 10 90 10%' ;;
  *) echo 'big zfspool active 900000000 0 900000000 0%'; echo 'local-lvm lvmthin active 100000000 0 100000000 0%' ;;
esac`,
  );
  tool(
    mm,
    'pveam',
    `echo "pveam $*" >> "$FAKE/calls.log"
case "$1" in
  available) printf 'system  debian-13-standard_13.1-2_amd64.tar.zst\\nsystem  debian-13-standard_13.10-1_amd64.tar.zst\\nsystem  debian-12-standard_12.7-1_amd64.tar.zst\\n' ;;
esac`,
  );
  tool(
    mm,
    'pvesh',
    `if [ "\${3-}" = --vmid ]; then [ ! -f "$FAKE/ct/$4.conf" ] || exit 2; echo "$4"; else echo ${CT}; fi`,
  );
  return mm;
}

const ctConf = (mm: Machine) => readFileSync(join(mm.fake, 'ct', `${CT}.conf`), 'utf8');
const hostEnv = (mm: Machine) => join(mm.data, 'host.env');
const CHANGES = /^pct (create|set|reboot|start|push)|^pveam download/;

/** 一度用意した状態にする */
function created(mm: Machine) {
  nodes(mm);
  const r = mm.tunerPc(['--yes']);
  expect(r.status, r.out).toBe(0);
  mm.put('tuner-container', 'tuner1\n');
  mm.put('layers', 'sha256:running\n');
  mm.put('calls.log', '');
}

describe('Proxmoxのホストのカードリーダー（docs/design/tuner-pc-decode.md §3.2）', () => {
  const lxcConf = (mm: Machine) => join(mm.fsroot, 'etc', 'pve', 'lxc', `${CT}.conf`);
  const rules = (mm: Machine) => join(mm.fsroot, 'etc', 'udev', 'rules.d', '99-mirune-card.rules');
  const CARD_LINES =
    'lxc.cgroup2.devices.allow: c 189:* rwm\n' +
    'lxc.mount.entry: /dev/bus/usb dev/bus/usb none bind,optional,create=dir\n';

  it('カードリーダーを、スナップショットの節より前に足した行で渡し、udevの規則を置いてから起動する', () => {
    m = proxmox();
    const r = m.tunerPc(['--yes'], '', ENV);
    expect(r.status, r.out).toBe(0);
    const conf = readFileSync(lxcConf(m), 'utf8');
    expect(conf).toContain(`\n${CARD_LINES}[before-update]`);
    // 注釈の行は足さない（Proxmoxが設定の先頭の説明に移し、URLの形に書き換えるため）
    expect(conf).not.toContain('# Mirune');
    expect(conf.indexOf('lxc.mount.entry')).toBeLessThan(conf.indexOf('[before-update]'));
    expect(conf.split('lxc.mount.entry').length).toBe(2);
    expect(readFileSync(rules(m), 'utf8')).toContain(
      'ENV{ID_USB_INTERFACES}=="*:0b????:*", MODE="0666"',
    );
    expect(at(m, /^udevadm trigger --subsystem-match=usb --action=change$/)).toBeLessThan(
      at(m, /^pct start 101$/),
    );
    // コンテナの中でも、カードリーダーで復号する
    expect(
      readFileSync(
        join(m.fake, 'ctroot', 'var', 'lib', 'mirune-tuner', 'mirakc', 'current', 'config.yml'),
        'utf8',
      ),
    ).toContain('decode-filter:');
  });

  it('2回目は、行を二重に足さず、LXCを再起動しない', () => {
    m = proxmox();
    created(m);
    const r = m.tunerPc(['--yes']);
    expect(r.status, r.out).toBe(0);
    expect(readFileSync(lxcConf(m), 'utf8').split('lxc.mount.entry').length).toBe(2);
    expect(m.called(/^pct (start|reboot)/)).toBe(false);
  });

  it('用意したあとでカードリーダーを渡すときは、確認してからLXCを再起動する', () => {
    m = proxmox();
    created(m);
    const conf = readFileSync(lxcConf(m), 'utf8');
    writeFileSync(lxcConf(m), conf.replace(CARD_LINES, ''));
    writeFileSync(join(m.fake, 'ct', `${CT}.status`), 'running\n');
    const r = m.tunerPc(['--yes']);
    expect(r.status, r.out).toBe(0);
    expect(readFileSync(lxcConf(m), 'utf8')).toContain(CARD_LINES);
    expect(m.called(/^pct reboot 101$/)).toBe(true);
  });

  it('カードリーダーを仮想マシンに渡しているときは、確認で止め、何も変更しない', () => {
    m = proxmox();
    const dev = join(m.sys, 'sys', 'bus', 'usb', 'devices', '1-2');
    mkdirSync(dev, { recursive: true });
    writeFileSync(join(dev, 'idVendor'), '04e6\n');
    writeFileSync(join(dev, 'idProduct'), '5810\n');
    const qdir = join(m.fsroot, 'etc', 'pve', 'qemu-server');
    mkdirSync(qdir, { recursive: true });
    writeFileSync(join(qdir, '110.conf'), 'name: rec\nusb0: host=04e6:5810\n');
    // スナップショットの節にだけある受け渡しは、今の設定ではないので数えない
    writeFileSync(join(qdir, '120.conf'), 'name: other\n[snap]\nusb0: host=1-2\n');
    const check = m.tunerPc(['--check'], '', ENV);
    expect(check.out).toContain('仮想マシン（番号：110）に渡しています');
    expect(check.out).not.toContain('120');
    expect(check.out).not.toContain('OK      B-CASのカードリーダーがあります');
    const r = m.tunerPc(['--yes'], '', ENV);
    expect(r.status).toBe(1);
    expect(r.out).toContain('qm set <仮想マシンの番号> --delete usbN');
    expect(m.called(/^pct create/)).toBe(false);
  });

  it('バスとポートで渡している仮想マシンも見つける', () => {
    m = proxmox();
    const qdir = join(m.fsroot, 'etc', 'pve', 'qemu-server');
    mkdirSync(qdir, { recursive: true });
    writeFileSync(join(qdir, '130.conf'), 'usb1: host=1-2,usb3=1\n');
    const r = m.tunerPc(['--check'], '', ENV);
    expect(r.out).toContain('仮想マシン（番号：130）に渡しています');
  });

  it('ホストにカードリーダーがなければ停止する', () => {
    m = proxmox();
    rmSync(join(m.dev, 'dev', 'bus', 'usb'), { recursive: true });
    const r = m.tunerPc(['--yes'], '', ENV);
    expect(r.status).toBe(1);
    expect(r.out).toContain('このホストにカードリーダーを接続してから');
    expect(m.called(/^pct create/)).toBe(false);
  });

  it('Proxmoxが印を先頭に移してURLの形にした設定でも、2行と印を外す', () => {
    m = proxmox();
    created(m);
    const conf = readFileSync(lxcConf(m), 'utf8');
    writeFileSync(
      lxcConf(m),
      '# Mirune%E3%81%AE%E3%83%81%E3%83%A5%E3%83%BC%E3%83%8A%E3%83%BC%E3%81%AE%E3%82%A4%E3%83%B3%E3%82%B9%E3%83%88%E3%83%BC%E3%83%A9%E3%83%BC%E3%81%8C%E8%B6%B3%E3%81%97%E3%81%BE%E3%81%97%E3%81%9F%EF%BC%88docs/design/tuner-pc-decode.md %C2%A73.2%EF%BC%89\n' +
        conf,
    );
    const r = m.tunerPc(['--uninstall', '--yes', '--set', 'CT_DESTROY=no']);
    expect(r.status, r.out).toBe(0);
    const after = readFileSync(lxcConf(m), 'utf8');
    expect(after).not.toContain('lxc.mount.entry');
    expect(after).not.toContain('# Mirune');
    expect(after).toContain('[before-update]');
  });

  it('LXCを残して削除すると、足した行と規則を外す', () => {
    m = proxmox();
    created(m);
    const r = m.tunerPc(['--uninstall', '--yes', '--set', 'CT_DESTROY=no']);
    expect(r.status, r.out).toBe(0);
    const conf = readFileSync(lxcConf(m), 'utf8');
    expect(conf).not.toContain('lxc.mount.entry');
    expect(conf).toContain('[before-update]');
    expect(existsSync(rules(m))).toBe(false);
  });
});

describe('Proxmoxのホスト', () => {
  it('ドライバーの導入、LXCの作成、デバイスの受け渡し、LXCの中での受信の段の順に進む', () => {
    m = proxmox();
    const r = m.tunerPc(['--yes'], '', ENV);
    expect(r.status, r.out).toBe(0);
    const order = [
      /^apt-get install -y dkms proxmox-headers-6\.14\.11-4-pve$/,
      /^apt-get install -y proxmox-default-headers$/,
      /^apt-get install -y proxmox-headers-6\.14$/,
      /^modprobe px4_drv$/,
      /^pveam download local debian-13-standard_13\.10-1_amd64\.tar\.zst$/,
      /^pct create 101 /,
      /^pct set 101 --dev0 /,
      /^pct start 101$/,
      /^pct push 101 /,
      /^pct exec 101 -- sh .*tuner-pc\.sh --answers .* --yes --text$/,
      /^docker compose build mirakc$/,
      /^scan\.sh scan$/,
      UP,
    ].map((re) => at(m, re));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(m.calls().find((l) => l.startsWith('pct create'))).toBe(
      'pct create 101 local:vztmpl/debian-13-standard_13.10-1_amd64.tar.zst --hostname mirune-tuner ' +
        '--unprivileged 1 --features nesting=1,keyctl=1 --memory 1024 --swap 512 ' +
        '--rootfs local-lvm:8 --net0 name=eth0,bridge=vmbr0,ip=dhcp --nameserver 192.0.2.53 ' +
        '--onboot 1 --tags mirune-tuner',
    );
    expect(ctConf(m)).toContain('dev7: /dev/pxmlt8video7,mode=0666');
    expect(readFileSync(hostEnv(m), 'utf8')).toContain('CTID=101\nDEVS=0:/dev/pxmlt8video0 ');
    expect(r.out).toContain('チューナーPCの用意が完了しました。');
    expect(r.out).toContain('次に、Miruneの画面で登録します。');
    expect(r.out).toContain(
      '設定の「マシンとチューナー」（初期設定の途中なら手順2）で、マシンを追加し',
    );
    // LXCに渡すのは、受信の段に必要なファイルのみ
    const opt = join(m.fake, 'ctroot', 'opt', 'mirune-tuner', 'deploy');
    expect(existsSync(join(opt, 'mirakc', 'Dockerfile'))).toBe(true);
    expect(existsSync(join(opt, 'install', 'install.sh'))).toBe(false);
  });

  it('2回目は、作成もデバイスの付け直しも再起動もしない', () => {
    m = proxmox();
    created(m);
    const r = m.tunerPc([]);
    expect(r.status, r.out).toBe(0);
    expect(m.called(/^pct (create|set|reboot|start)/)).toBe(false);
    expect(m.called(/^pct exec 101 -- sh .*tuner-pc\.sh/)).toBe(true);
    // 再実行では、マシンの追加ではなく、検出し直す手順を案内する。画面の名前は「マシンとチューナー」
    expect(r.out).toContain('再度追加する必要はありません');
    expect(r.out).toContain('設定の「マシンとチューナー」で、このマシンの「チューナーを検出」');
    expect(r.out).not.toContain('マシンと保存先');
  });

  it('デバイスが増えたら、自分のdevNのみ付け直して再起動する。利用者のdevNは残す', () => {
    m = proxmox();
    created(m);
    writeFileSync(join(m.fake, 'ct', `${CT}.conf`), `${ctConf(m)}dev8: /dev/ttyUSB0\n`);
    writeFileSync(join(m.dev, 'dev', 'pxmlt8video8'), '');
    m.put('major-pxmlt8video8', 'f4\n');
    const r = m.tunerPc(['--yes']);
    expect(r.status, r.out).toBe(0);
    expect(m.called(/^pct set 101 --delete dev0,dev1,dev2,dev3,dev4,dev5,dev6,dev7$/)).toBe(true);
    expect(ctConf(m)).toContain('dev8: /dev/ttyUSB0\n');
    expect(ctConf(m)).toContain('dev9: /dev/pxmlt8video8,mode=0666');
    expect(m.called(/^pct reboot 101$/)).toBe(true);
  });

  it('付け直しを「いいえ」にしたら、何も変更しない', () => {
    m = proxmox();
    created(m);
    writeFileSync(join(m.dev, 'dev', 'pxmlt8video8'), '');
    m.put('major-pxmlt8video8', 'f4\n');
    const r = m.tunerPc([], 'n\n');
    expect(r.status, r.out).toBe(2);
    expect(m.called(CHANGES)).toBe(false);
  });

  it.each([
    ['ホスト名', 'hostname: web\ntags: mirune-tuner\n'],
    ['タグ', 'hostname: mirune-tuner\ntags: web\n'],
    ['タグなし', 'hostname: mirune-tuner\n'],
  ])('記録した番号のコンテナの%sが違えば、触れずに停止する', (_name, conf) => {
    m = proxmox();
    created(m);
    writeFileSync(join(m.fake, 'ct', `${CT}.conf`), conf);
    const r = m.tunerPc(['--yes']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('操作しません');
    expect(m.called(CHANGES)).toBe(false);
    expect(m.called(/^pct exec/)).toBe(false);
  });

  it('番号の指定が使用中なら、作成しない', () => {
    m = proxmox();
    nodes(m);
    writeFileSync(join(m.fake, 'ct', '100.conf'), 'hostname: web\n');
    const r = m.tunerPc(['--yes', '--set', 'CT_ID=100']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('番号100 は使用できません');
    expect(m.called(CHANGES)).toBe(false);
  });

  it('固定のアドレスとVLAN、ストレージの指定', () => {
    m = proxmox();
    nodes(m);
    const sets = [
      'CT_ADDRESS=192.0.2.20/24',
      'CT_GATEWAY=192.0.2.1',
      'CT_VLAN=10',
      'CT_STORAGE=big',
    ];
    const r = m.tunerPc(['--yes', ...sets.flatMap((v) => ['--set', v])]);
    expect(r.status, r.out).toBe(0);
    expect(ctConf(m)).toContain(
      'net0: name=eth0,bridge=vmbr0,ip=192.0.2.20/24,gw=192.0.2.1,tag=10',
    );
    expect(ctConf(m)).toContain('rootfs: big:8');
  });

  it('対話では、コンテナの中の質問にも回答できる', () => {
    m = proxmox();
    nodes(m);
    // 番号、ストレージ、アドレス、作成、給電、局の検出
    const r = m.tunerPc(['--text'], '\n\n\n\n\n\n');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('local-lvm（lvmthin、空き95.4 GB）');
    expect(r.out).toContain('受信できる局をいま検出しますか');
    expect(r.out).not.toContain('ブリッジ');
  });

  it('作成を「いいえ」にしたら、コンテナを作成しない', () => {
    m = proxmox();
    nodes(m);
    const r = m.tunerPc(['--yes', '--set', 'CT_CREATE=no']);
    expect(r.status).toBe(1);
    expect(m.called(CHANGES)).toBe(false);
    expect(existsSync(hostEnv(m))).toBe(false);
  });

  it('--checkと--dry-runでは、何も作成しない', () => {
    m = proxmox();
    for (const option of ['--check', '--dry-run']) {
      const r = m.tunerPc([option]);
      expect(r.status, r.out).toBe(0);
      if (option === '--dry-run') expect(r.out).toContain('pct create 101 ');
    }
    expect(
      m.called(/^modprobe|^apt-get|^pct (create|set|start|push|exec)|^pveam (update|download)/),
    ).toBe(false);
    expect(existsSync(hostEnv(m))).toBe(false);
  });

  it('ドライバーを導入してもデバイスがなければ、仮想マシンのパススルーを案内する', () => {
    m = proxmox();
    m.rm('modprobe-px4_drv');
    const r = m.tunerPc(['--yes'], '', ENV);
    expect(r.status).toBe(1);
    expect(r.out).toContain('パススルーを外して仮想マシンを停止する');
    expect(m.called(CHANGES)).toBe(false);
  });

  it('PT3のみなら停止する', () => {
    m = proxmox();
    rmSync(join(m.sys, 'sys', 'bus', 'usb'), { recursive: true });
    mkdirSync(join(m.dev, 'dev', 'dvb', 'adapter0'), { recursive: true });
    const r = m.tunerPc(['--yes']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('コンテナに渡せません');
    expect(m.called(CHANGES)).toBe(false);
  });

  it('proxmox-headersがなければ、pve-headersを導入する。一覧の更新の失敗では停止しない', () => {
    m = proxmox();
    const apt = readFileSync(join(m.bin, 'apt-get'), 'utf8');
    writeFileSync(
      join(m.bin, 'apt-get'),
      apt.replace(
        'bin=$(dirname "$0")',
        'case "$*" in update*|*"dkms proxmox-headers"*) exit 100 ;; esac\nbin=$(dirname "$0")',
      ),
    );
    const r = m.tunerPc(['--yes'], '', ENV);
    expect(r.status, r.out).toBe(0);
    expect(m.called(/^apt-get install -y dkms pve-headers-6\.14\.11-4-pve$/)).toBe(true);
  });

  it('コンテナの中で停止したら、ホストも停止する', () => {
    m = proxmox();
    nodes(m);
    m.put('isdb-scan-mode', 'empty');
    const r = m.tunerPc(['--yes']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('受信できる局を検出できませんでした');
    expect(r.out).toContain('コンテナ（番号101）の中で停止しました');
  });
});

describe('起動のときにデバイスとLXCを揃えるサービス', () => {
  const unit = (mm: Machine) =>
    join(mm.fsroot, 'etc', 'systemd', 'system', 'mirune-tuner-sync.service');
  const rules = (mm: Machine) => join(mm.fsroot, 'etc', 'udev', 'rules.d', '99-mirune-tuner.rules');
  const script = (mm: Machine) =>
    join(mm.fsroot, 'usr', 'local', 'lib', 'mirune-tuner', 'host-sync.sh');

  /** 配置されたhost-sync.shを流す */
  function sync(mm: Machine) {
    mm.put('calls.log', '');
    const r = spawnSync(testShell(), [script(mm)], {
      encoding: 'utf8',
      env: {
        PATH: mm.bin,
        FAKE: mm.fake,
        INSTALL_DEV_ROOT: mm.dev,
        MIRUNE_TUNER_DATA_DIR: mm.data,
        MIRUNE_SYNC_WAIT: '0',
      },
    });
    return { status: r.status, out: r.stdout + r.stderr };
  }

  it('サービスと規則を配置して有効にする。2回目は書き直さない', () => {
    m = proxmox();
    created(m);
    expect(readFileSync(unit(m), 'utf8')).toContain('After=pve-guests.service');
    expect(readFileSync(rules(m), 'utf8')).toContain(
      'ACTION=="add", KERNEL=="pxmlt8video7", TAG+="systemd", ENV{SYSTEMD_WANTS}+="mirune-tuner-sync.service"',
    );
    const files = [unit(m), rules(m), script(m)];
    for (const f of files) utimesSync(f, 0, 0);
    const r = m.tunerPc(['--yes']);
    expect(r.status, r.out).toBe(0);
    for (const f of files) expect(statSync(f).mtimeMs).toBe(0);
    expect(m.called(/^systemctl (daemon-reload|enable)|^udevadm control/)).toBe(false);
  });

  it('停止していれば起動し、番号が同じなら何もせず、違えば再起動する', () => {
    m = proxmox();
    created(m);
    writeFileSync(join(m.fake, 'ct', `${CT}.status`), 'stopped\n');
    let r = sync(m);
    expect(r.status, r.out).toBe(0);
    expect(m.called(/^pct start 101$/)).toBe(true);

    r = sync(m);
    expect(r.status, r.out).toBe(0);
    expect(m.called(/^pct (start|reboot)/)).toBe(false);

    m.put('ct-major-pxmlt8video3', 'f5\n');
    r = sync(m);
    expect(r.status, r.out).toBe(0);
    expect(m.called(/^pct reboot 101$/)).toBe(true);
  });

  it('デバイスが揃わなければ失敗し、LXCを操作しない', () => {
    m = proxmox();
    created(m);
    rmSync(join(m.dev, 'dev', 'pxmlt8video5'));
    const r = sync(m);
    expect(r.status).toBe(1);
    expect(r.out).toContain('デバイスが揃わない： /dev/pxmlt8video5');
    expect(m.called(/^pct (start|reboot)/)).toBe(false);
  });

  it('番号のコンテナが別のものなら、操作しない', () => {
    m = proxmox();
    created(m);
    writeFileSync(join(m.fake, 'ct', `${CT}.conf`), 'hostname: web\n');
    expect(sync(m).status).toBe(1);
    expect(m.called(/^pct (start|reboot)/)).toBe(false);
  });
});

describe('--uninstall', () => {
  const unit = (mm: Machine) =>
    join(mm.fsroot, 'etc', 'systemd', 'system', 'mirune-tuner-sync.service');
  const DRIVER = /^(modprobe|apt-get|dkms)/;

  it('Proxmox：LXCとサービスと状態を削除し、ドライバーは残す', () => {
    m = proxmox();
    created(m);
    const r = m.tunerPc(['--uninstall', '--yes']);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('番号101、ホスト名mirune-tuner');
    expect(m.called(/^pct stop 101$/)).toBe(true);
    expect(m.called(/^pct destroy 101$/)).toBe(true);
    expect(m.called(/^systemctl disable --now mirune-tuner-sync\.service$/)).toBe(true);
    expect(m.called(/^systemctl daemon-reload$/)).toBe(true);
    expect(m.called(DRIVER)).toBe(false);
    expect(existsSync(unit(m))).toBe(false);
    expect(existsSync(join(m.fsroot, 'usr', 'local', 'lib', 'mirune-tuner'))).toBe(false);
    expect(existsSync(m.data)).toBe(false);
  });

  it('Proxmox：「いいえ」ならLXCと番号の記録を残す', () => {
    m = proxmox();
    created(m);
    const r = m.tunerPc(['--uninstall', '--text'], 'n\n');
    expect(r.status, r.out).toBe(0);
    expect(m.called(/^pct (stop|destroy)/)).toBe(false);
    expect(existsSync(hostEnv(m))).toBe(true);
    expect(existsSync(unit(m))).toBe(false);
  });

  it.each([
    ['ホスト名', 'hostname: web\ntags: mirune-tuner\n'],
    ['タグ', 'hostname: mirune-tuner\ntags: web\n'],
  ])('Proxmox：%sが違うコンテナは削除しない', (_name, conf) => {
    m = proxmox();
    created(m);
    writeFileSync(join(m.fake, 'ct', `${CT}.conf`), conf);
    const r = m.tunerPc(['--uninstall', '--yes']);
    expect(r.status, r.out).toBe(2);
    expect(m.called(/^pct (stop|destroy)/)).toBe(false);
  });

  it('--checkと--dry-runでは、何も削除しない', () => {
    m = proxmox();
    created(m);
    for (const option of ['--check', '--dry-run']) {
      const r = m.tunerPc(['--uninstall', option]);
      expect(r.status, r.out).toBe(0);
    }
    expect(m.called(/^pct (stop|destroy)|^systemctl/)).toBe(false);
    expect(existsSync(unit(m))).toBe(true);
    expect(existsSync(hostEnv(m))).toBe(true);
  });

  it('UbuntuかDebianのマシン：コンテナ、イメージ、状態を削除する', () => {
    m = machine();
    installed(m);
    const r = m.tunerPc(['--uninstall', '--yes']);
    expect(r.status, r.out).toBe(0);
    expect(m.called(/^docker compose down --rmi all$/)).toBe(true);
    expect(m.called(DRIVER)).toBe(false);
    expect(existsSync(m.data)).toBe(false);
  });

  it('チューナーPCがないマシンでは、何も削除しない', () => {
    m = machine();
    const r = m.tunerPc(['--uninstall', '--yes']);
    expect(r.status, r.out).toBe(0);
    expect(m.called(/^docker compose down/)).toBe(false);
  });
});
