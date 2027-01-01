import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  envValue,
  makeWslMachine,
  setSystemMounts,
  standard,
  standardSets,
  tailscaleStatus,
  type Machine,
} from './harness';

/*
 * インストーラー（install.sh）をWindows（WSL2）のdistroの中で動かしたとき。
 * Windows側のインストーラー（deploy/windows/）が下ごしらえ（distro、Docker Engine、録画用のディスクのfstab、
 * tailscale serve）をして、distroの中でこれを動かす。WSL2の録画サーバーには、チューナーもカードリーダーも接続しない
 * （チューナーPCで復号する。docs/design/tuner-pc-decode.md §6）。
 */

let m: Machine;

afterEach(() => {
  m.cleanup();
});

describe('Windows（WSL2）', () => {
  it('WSL2と分かる。ルートの仮想ディスクとWSLgの置き場は候補に数えず、録画用のディスクをHDDとして勧める', () => {
    m = makeWslMachine();
    const r = m.run(['--dry-run', '--yes', '--set', `DATA_DIR=${m.data}`]);
    expect(r.out).toContain('Windows（WSL2）の上で動作しています');
    expect(r.out).toContain('docs/runbook/install-windows.md');
    expect(r.out).toContain('ディスク：ルート以外に1個のマウントがあります');
    expect(r.out).not.toContain('/mnt/wslg');
    expect(r.out).toMatch(new RegExp(`${m.hdd}\\s+HDD`));
    expect(r.out).toContain(`MIRUNE_RING_ROOT：（なし） → ${m.hdd}/mirune/ring`);
    expect(r.status).toBe(0);
  });

  it('カーネルのヘッダーの読み取り専用の仮想ディスク（WSL 3.0）は、置き場所の候補に数えない', () => {
    m = makeWslMachine();
    const headers = '/usr/src/linux-headers-6.18.58.1-microsoft-standard-WSL2';
    m.put(
      'lsblk.out',
      [
        'NAME="sdb" PKNAME="" TYPE="disk" ROTA="1" RO="1" SIZE="102121472" MOUNTPOINT="' +
          headers +
          '" MODEL="Virtual Disk"',
        'NAME="sdf" PKNAME="" TYPE="disk" ROTA="1" RO="0" SIZE="1099511627776" MOUNTPOINT="/mnt/wslg/distro" MODEL="Virtual Disk"',
        '',
      ].join('\n'),
    );
    setSystemMounts(m, ['/']);
    const r = m.run([
      '--dry-run',
      '--yes',
      '--set',
      `DATA_DIR=${m.data}`,
      '--set',
      'ALLOW_BACKUP_SAME_DISK=yes',
    ]);
    expect(r.out).not.toContain(headers);
    expect(r.out).toMatch(/^ {2}\/ {2}不明/m);
    expect(r.out).toMatch(new RegExp(`全録の録画\\s+${m.data}/ring`));
    // 2：バックアップをデータベースと同じディスクに置く警告つきで進む
    expect(r.status).toBe(2);
  });

  it('Tailscaleの名前はWindows側のtailscale.exeから取り、tailscale serveはdistroの中では実行しない', () => {
    m = makeWslMachine();
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.out).toContain('Tailscale：machine.example.ts.net');
    expect(r.out).toContain('Windows側で tailscale serve を設定します');
    expect(r.out).toContain('tailscale serve --bg --https=443 http://127.0.0.1:8730');
    // LANのアドレスは案内せず（WSL2のNATでは届かない）、このPCのブラウザで開くアドレスを案内する
    expect(r.out).toContain(
      'このPCのブラウザで http://localhost:8730/ を開くと、初期設定が始まります',
    );
    expect(r.out).not.toContain('192.0.2.10');
    // 質問もしない（Windows側のインストーラーが行う）。ログインの手伝いもdistroの中では行わない
    expect(r.out).not.toContain('tailscale serveを設定して');
    expect(m.called(/serve --bg/)).toBe(false);
    expect(m.called(/tailscale up/)).toBe(false);
    expect(m.called(/^sudo tailscale/)).toBe(false);
    expect(r.status).toBe(0);
  });

  it('Windows側のTailscaleが未ログインでも、distroの中ではログインを手伝わず、警告にもしない', () => {
    m = makeWslMachine();
    m.put('tailscale.json', tailscaleStatus('NeedsLogin'));
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    expect(r.out).toContain('Tailscaleにログインしていません');
    expect(m.called(/tailscale/)).toBe(true); // status --json（Windows側のtailscale.exe）のみ
    expect(m.called(/tailscale up|serve/)).toBe(false);
  });

  it('/dev/dri があってもIntelのGPUとはみなさず、intelは選択できない', () => {
    m = makeWslMachine({ nvidia: false });
    mkdirSync(join(m.dev, 'dev', 'dri', 'renderD128'), { recursive: true });
    let r = m.run(['--check']);
    expect(r.out).not.toContain('IntelのGPU（/dev/dri）があります');
    expect(r.out).toContain('Windows（WSL2）では、変換はNVIDIAのGPUのみ使用できます');
    r = m.run(['--yes', ...standardSets(m, { GPU: 'intel' })]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('GPUの指定が正しくありません（intel）');
  });

  it('Container Toolkitがないときは、distroの中にLinux用のドライバを導入しないよう案内する', () => {
    m = makeWslMachine();
    m.put('runtimes', '{"runc":{}}\n');
    const r = m.run(['--check']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('このdistroにNVIDIA Container Toolkitが導入されていません');
    expect(r.out).toContain('distroの中にLinux用のドライバは導入しないでください');
  });

  it('nvidia-smiがPATHになくても、Windowsのドライバの置き場（/usr/lib/wsl/lib）のものを使用する', () => {
    m = makeWslMachine({ nvidia: false });
    const wslLib = join(m.root, 'wsl-lib');
    mkdirSync(wslLib, { recursive: true });
    m.put('nvidia-smi.out', 'NVIDIA GeForce RTX 2080 Ti, 610.88\n');
    const smi = join(wslLib, 'nvidia-smi');
    // 作り物のnvidia-smiを、WSLの置き場に置く
    writeFileSync(smi, '#!/bin/sh\ncat "$FAKE/nvidia-smi.out"\n');
    chmodSync(smi, 0o755);
    const r = m.run(['--check'], '', { INSTALL_WSL_LIB: wslLib });
    expect(r.out).toContain(
      'NVIDIAのGPU：NVIDIA GeForce RTX 2080 Ti, 610.88（Container Toolkitあり）',
    );
  });

  it('ポート8730をほかのdistroのコンテナが使用していれば、空いているポートを選択し、.envと動作確認に使用する', () => {
    m = makeWslMachine();
    m.put(
      'ss.out',
      'LISTEN 0 4096 *:8730 *:*\nLISTEN 0 4096 127.0.0.1:8731 0.0.0.0:* users:(("node",pid=9,fd=3))\n',
    );
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.out).toContain('画面のポートに8732を提案します');
    expect(r.out).toContain('ポート8732（画面）は空いています');
    expect(envValue(m, 'MIRUNE_HTTP_PORT')).toBe('8732');
    expect(m.called(/^curl .*http:\/\/127\.0\.0\.1:8732\/api\/health/)).toBe(true);
    expect(r.out).toContain('このPCのブラウザで http://localhost:8732/ を開くと');
    expect(r.out).toContain('tailscale serve --bg --https=443 http://127.0.0.1:8732');
    expect(r.status).toBe(0);

    // 再実行では .envの値を使い、選び直さない
    const again = m.run(['--check']);
    expect(again.out).not.toContain('画面のポートを');
  });

  it('ポートを指定したとき（--set HTTP_PORT）は選び直さず、使用されていれば停止する', () => {
    m = makeWslMachine();
    m.put('ss.out', 'LISTEN 0 4096 *:8730 *:*\n');
    const r = m.run(['--check', '--set', 'HTTP_PORT=8730']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('ポート8730（画面）は、すでに別のプログラムが使用しています');
    expect(r.out).toContain('ほかのdistro（Docker Desktopなど）のコンテナのポート');
    expect(r.out).toContain('--set HTTP_PORT=番号');
  });

  it('セッションでマウントした置き場が、Dockerを動かす側（systemd）から見えないときは停止する', () => {
    m = makeWslMachine();
    setSystemMounts(m, ['/']);
    let r = m.run(['--check']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('Miruneのコンテナを動作させる仕組み（Docker）からは認識できません');
    expect(r.out).toContain(m.hdd);
    expect(r.out).toContain('wsl --terminate mirune');

    r = m.run(['--yes', ...standardSets(m)], '', { WSL_DISTRO_NAME: 'mirune-try' });
    expect(r.status).toBe(1);
    expect(r.out).toContain('wsl --terminate mirune-try');
    expect(m.called(/docker compose (build|up)/)).toBe(false);
  });

  it('Windowsのドライブ（/mnt/c）を置き場にすると停止する', () => {
    m = makeWslMachine();
    const r = m.run(['--yes', ...standardSets(m, { ARCHIVE_ROOT: '/mnt/c/Mirune/archive' })]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('置き場所（/mnt/c/Mirune/archive）がWindowsのドライブの上です');
    expect(m.called(/docker compose (build|up)/)).toBe(false);
  });

  it('カードリーダーが見えないときは、チューナーPCに接続するよう案内する', () => {
    m = makeWslMachine({ lsusb: false });
    const r = m.run(['--check']);
    expect(r.out).toContain('カードリーダーはチューナーPCに接続してください');
    expect(r.out).not.toContain('LAN越し');
  });

  it('前の答えの CARD_READER=remote は、no として進める（WSL2でも停止しない）', () => {
    m = makeWslMachine({ lsusb: false });
    const r = m.run(['--yes', ...standardSets(m), '--set', 'CARD_READER=remote']);
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain('LAN越しのカードリーダーは廃止しました');
    expect(r.out).not.toContain('まだ利用できません');
  });
});

describe('Linux（WSL2でない）の動きは変更されない', () => {
  it('WSL2の案内は出さず、MIRUNE_HTTP_PORTも書かない（既定の8730）', () => {
    m = standard();
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    expect(r.out).not.toContain('WSL2');
    expect(envValue(m, 'MIRUNE_HTTP_PORT')).toBeUndefined();
    expect(m.called(/^sudo tailscale serve --bg --https=443 http:\/\/127\.0\.0\.1:8730$/)).toBe(
      true,
    );
  });

  it('8730が使用されていて指定がなければ、WSL2でなくても空きのポートを選択し、.envと動作確認に使用する', () => {
    m = standard();
    m.put('ss.out', 'LISTEN 0 4096 127.0.0.1:8730 0.0.0.0:* users:(("node",pid=812,fd=19))\n');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    expect(r.out).toContain('画面のポートに8731を提案します');
    expect(envValue(m, 'MIRUNE_HTTP_PORT')).toBe('8731');
    expect(m.called(/^curl .*http:\/\/127\.0\.0\.1:8731\/api\/health/)).toBe(true);
    expect(r.out).toContain('http://192.0.2.10:8731/ を開くと');
  });

  it('--set HTTP_PORTで画面のポートを変えられる（.env、動作確認、tailscale serve）', () => {
    m = standard();
    const r = m.run(['--yes', ...standardSets(m, { HTTP_PORT: '8800' })]);
    expect(r.status).toBe(0);
    expect(envValue(m, 'MIRUNE_HTTP_PORT')).toBe('8800');
    expect(m.called(/^sudo tailscale serve --bg --https=443 http:\/\/127\.0\.0\.1:8800$/)).toBe(
      true,
    );
    const bad = m.run(['--check', '--set', 'HTTP_PORT=80']);
    expect(bad.status).toBe(1);
    expect(bad.out).toContain('画面のポートの指定が正しくありません（80）');
  });

  it('前のバージョンの--set WEB_PORTは、知らない鍵として停止する', () => {
    m = standard();
    const r = m.run(['--check', '--set', 'WEB_PORT=3000']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('知らない質問の鍵です：WEB_PORT');
  });
});
