import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { standard, standardSets, type Machine } from './harness';

/*
 * インストーラー（install.sh）とアンインストーラー：廃止したLAN越しのカードリーダー（usbip）の移行
 * （docs/design/tuner-pc-decode.md §5.3）。前のバージョンが置いた待機のサービス・vhci-hcdの読み込みの設定・
 * 全録の状態ディレクトリの接続の設定を、再実行と --regenerate-compose とアンインストールで削除する。
 * usbip、systemctlは作り物（harness.ts）。/etc の書き先はfsroot/ の下。
 */

let m: Machine;

afterEach(() => {
  m.cleanup();
});

const fsFile = (rel: string) => join(m.fsroot, rel);
const read = (path: string) => readFileSync(path, 'utf8');
const sets = (mm: Machine, extra: Record<string, string> = {}) => [
  '--yes',
  ...standardSets(mm, extra),
];
const UNIT = 'etc/systemd/system/mirune-card-usbip.service';
const MODULES = 'etc/modules-load.d/mirune-usbip.conf';
const STATE_FILES = [
  'card-remote.conf',
  'card-remote.last',
  'card-remote.status',
  'card-remote.reader',
  'card-usbip.ready',
];
const RETIRED = 'LAN越しのカードリーダーは廃止しました';
const PORTS = [
  'Imported USB devices',
  '====================',
  'Port 00: <Port in Use> at High Speed(480Mbps)',
  '       Identive : CLOUD 2700 R (04e6:5790)',
  '       11-1 -> usbip://192.0.2.10:3240/1-4',
  '           -> remote bus/dev 001/004',
  'Port 01: <Port in Use> at High Speed(480Mbps)',
  '       11-2 -> usbip://192.0.2.20:3240/1-2',
  '',
].join('\n');

/** 前のバージョンが置いた部品（待機のサービス、読み込みの設定、接続の設定と記録、usbipのツール）を置く */
function putOldParts(mm: Machine) {
  for (const rel of [UNIT, MODULES]) {
    mkdirSync(dirname(join(mm.fsroot, rel)), { recursive: true });
    writeFileSync(join(mm.fsroot, rel), '# Miruneのインストーラーが置きました\n');
  }
  const st = join(mm.data, 'mirakc-a');
  mkdirSync(st, { recursive: true });
  writeFileSync(join(st, 'card-remote.conf'), 'address=192.0.2.10\n');
  writeFileSync(join(st, 'card-remote.last'), '192.0.2.10\n');
  writeFileSync(join(st, 'card-remote.status'), 'state=attached\nat=0\n');
  writeFileSync(join(st, 'card-remote.reader'), 'Identive CLOUD 2700 R\n');
  writeFileSync(join(st, 'card-usbip.ready'), '');
  copyFileSync(join(mm.fake, 'usbip.fake'), join(mm.bin, 'usbip'));
  chmodSync(join(mm.bin, 'usbip'), 0o755);
  mm.put('usbip-port.out', PORTS);
}

function expectRemoved(mm: Machine) {
  expect(existsSync(join(mm.fsroot, UNIT))).toBe(false);
  expect(existsSync(join(mm.fsroot, MODULES))).toBe(false);
  for (const f of STATE_FILES) expect(existsSync(join(mm.data, 'mirakc-a', f))).toBe(false);
}

describe('質問（CARD_READER は yes / no の2つ）', () => {
  it('新しいインストールでは、待機のサービスも読み込みの設定も置かない。全録のコンテナにはUSBのデバイスを渡す', () => {
    m = standard();
    const r = m.run(sets(m, { CARD_READER: 'no' }));
    expect([0, 2]).toContain(r.status);
    expect(existsSync(fsFile(UNIT))).toBe(false);
    expect(existsSync(fsFile(MODULES))).toBe(false);
    expect(
      m.called(/mirune-card-usbip|modprobe vhci-hcd|apt-get install -y (usbip|linux-tools)/),
    ).toBe(false);
    expect(r.out).not.toContain(RETIRED);
    // 全録の再作成を避けるため、noでもUSBのデバイスを渡したままにする（docs/design/tuner-pc-decode.md §5.3）
    const local = read(join(m.deploy, 'compose.local.yml'));
    expect(local).toContain('/dev/bus/usb:/dev/bus/usb');
    expect(local).toContain("'c 189:* rmw'");
  });

  it('--set CARD_READER=remote は、警告して no として進める（停止しない）', () => {
    m = standard();
    const r = m.run(sets(m, { CARD_READER: 'remote' }));
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain(
      'LAN越しのカードリーダーは廃止しました。カードリーダーをチューナーPCかこのマシンに接続してください。',
    );
    expect(r.out).toContain('カードリーダー        このマシンにはない');
    expect(read(join(m.deploy, '.install-state', 'answers.env'))).toContain('CARD_READER=no');
    expect(existsSync(fsFile(UNIT))).toBe(false);
  });

  it('前の回答の answers.env の CARD_READER=remote は no として扱い、CARD_REMOTE は残さない', () => {
    m = standard();
    expect([0, 2]).toContain(m.run(sets(m, { CARD_READER: 'no' })).status);
    const answers = join(m.deploy, '.install-state', 'answers.env');
    writeFileSync(
      answers,
      `${read(answers).replace(/^CARD_READER=.*$/m, 'CARD_READER=remote')}CARD_REMOTE=192.0.2.10\n`,
    );
    const r = m.run(['--reconfigure', '--yes', ...standardSets(m)]);
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain(RETIRED);
    const after = read(answers);
    expect(after).toContain('CARD_READER=no');
    expect(after).not.toContain('CARD_REMOTE');
    // 次の実行では、もう知らせない
    expect(m.run(['--reconfigure', '--yes', ...standardSets(m)]).out).not.toContain(RETIRED);
  });

  it('--answers のファイルの CARD_REMOTE と CARD_USBIP_INSTALL は、警告して無視する', () => {
    m = standard();
    const file = join(m.root, 'answers.env');
    writeFileSync(file, 'CARD_READER=no\nCARD_REMOTE=192.0.2.10\nCARD_USBIP_INSTALL=yes\n');
    const r = m.run(['--yes', '--answers', file, ...standardSets(m)]);
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain(
      'CARD_REMOTE は、LAN越しのカードリーダーの廃止で質問から外れたため無視します',
    );
    expect(r.out).toContain(
      'CARD_USBIP_INSTALL は、LAN越しのカードリーダーの廃止で質問から外れたため無視します',
    );
  });
});

describe('導入済みの環境の移行', () => {
  it('--regenerate-compose で、待機のサービス・読み込みの設定・接続の設定を削除し、接続中のリーダーを切断する', () => {
    m = standard();
    expect([0, 2]).toContain(m.run(sets(m, { CARD_READER: 'no' })).status);
    putOldParts(m);
    m.put('calls.log', '');
    const r = m.run(['--regenerate-compose', ...sets(m, { CARD_READER: 'no' })]);
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain(RETIRED);
    expect(m.called(/^systemctl disable --now mirune-card-usbip\.service$/)).toBe(true);
    expect(m.called(/^systemctl daemon-reload$/)).toBe(true);
    // 前に接続した相手（192.0.2.10）のみ切断する。ほかのアドレスからのものは切断しない
    expect(m.called(/^usbip detach -p 00$/)).toBe(true);
    expect(m.called(/^usbip detach -p 01$/)).toBe(false);
    expect(existsSync(join(m.data, 'mirakc-a', 'restart-pcscd'))).toBe(true);
    expectRemoved(m);
    // usbipのパッケージは削除しない
    expect(m.called(/^apt-get (remove|purge)/)).toBe(false);
    expect(r.out).toContain('導入したusbipのツール（パッケージ）は削除していません');
    // USBのデバイスは渡したまま
    expect(read(join(m.deploy, 'compose.local.yml'))).toContain('/dev/bus/usb:/dev/bus/usb');
  });

  it('通常の再実行と --reconfigure でも削除する。残っていなければ何もしない', () => {
    m = standard();
    expect([0, 2]).toContain(m.run(sets(m, { CARD_READER: 'yes' })).status);
    putOldParts(m);
    expect([0, 2]).toContain(m.run(sets(m)).status);
    expectRemoved(m);
    putOldParts(m);
    expect([0, 2]).toContain(m.run(['--reconfigure', ...sets(m)]).status);
    expectRemoved(m);
    m.put('calls.log', '');
    const r = m.run(['--reconfigure', ...sets(m)]);
    expect(r.out).not.toContain(RETIRED);
    expect(m.called(/mirune-card-usbip|usbip /)).toBe(false);
  });

  it('画面でLAN越しに切り替えていた環境（card-remote.confのみ）も、知らせてから削除する', () => {
    m = standard();
    expect([0, 2]).toContain(m.run(sets(m, { CARD_READER: 'no' })).status);
    writeFileSync(join(m.data, 'mirakc-a', 'card-remote.conf'), 'address=192.0.2.10\n');
    const r = m.run(['--reconfigure', '--yes', ...standardSets(m)]);
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain(RETIRED);
    expect(existsSync(join(m.data, 'mirakc-a', 'card-remote.conf'))).toBe(false);
  });

  it('--dry-run では表示のみで、何も削除しない', () => {
    m = standard();
    expect([0, 2]).toContain(m.run(sets(m, { CARD_READER: 'no' })).status);
    putOldParts(m);
    m.put('calls.log', '');
    const r = m.run(['--regenerate-compose', '--dry-run', ...sets(m, { CARD_READER: 'no' })]);
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain('（--dry-runのため、削除していません）');
    expect(existsSync(fsFile(UNIT))).toBe(true);
    expect(existsSync(join(m.data, 'mirakc-a', 'card-remote.conf'))).toBe(true);
    expect(m.called(/usbip detach|disable --now mirune-card-usbip/)).toBe(false);
  });
});

describe('--check とアンインストーラー', () => {
  it('--check：部品が残っていれば、インストールのときに削除すると知らせる', () => {
    m = standard();
    expect([0, 2]).toContain(m.run(sets(m, { CARD_READER: 'no' })).status);
    putOldParts(m);
    const r = m.run(['--check', ...standardSets(m)]);
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain(
      '待機のサービス（mirune-card-usbip.service）と接続の設定は、インストールのときに削除します',
    );
    expect(existsSync(fsFile(UNIT))).toBe(true);
  });

  it('アンインストールで、サービス・読み込みの設定・接続の設定を削除し、接続中のリーダーを切断する', () => {
    m = standard();
    expect([0, 2]).toContain(m.run(sets(m, { CARD_READER: 'no' })).status);
    putOldParts(m);
    m.put('calls.log', '');
    const r = m.uninstall(['--yes']);
    expect(r.out).toContain('廃止したLAN越しのカードリーダー');
    expect(m.called(/^usbip detach -p 00$/)).toBe(true);
    expect(existsSync(fsFile(UNIT))).toBe(false);
    expect(existsSync(fsFile(MODULES))).toBe(false);
  });
});
