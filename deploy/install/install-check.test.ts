import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listTree, standard, standardSets, type Machine } from './harness';

/*
 * インストーラー（install.sh）の流れ：前提の確認。
 * 本物のdockerやデバイスは使わず、PATHを作り物の置き場だけにして確かめる（作り物はharness.ts）。
 * 実際のdocker composeに通す試験はcompose.test.ts。
 */

let m: Machine;

afterEach(() => {
  m.cleanup();
});

describe('--check', () => {
  beforeEach(() => {
    m = standard();
  });

  it('前提を確認するのみで、何も作らず、sudoもcomposeも呼ばない', () => {
    const before = listTree(m.deploy);
    const r = m.run(['--check']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('--checkのため、ここで終了します');
    expect(r.out).toContain('Docker Engine 29.1.0');
    expect(listTree(m.deploy)).toEqual(before);
    expect(m.called(/^sudo |docker compose (build|up|run)/)).toBe(false);
  });

  it('ディスクが1本のマシンは、別のディスクがなくて停止する理由として「要対応」にする（許す指定があれば警告）', () => {
    m.put('mounts', '/ 100 41943040\n');
    m.put(
      'lsblk.out',
      'NAME="vda1" PKNAME="vda" TYPE="part" ROTA="0" SIZE="68719476736" MOUNTPOINT="/" MODEL=""\n',
    );
    const r = m.run(['--check']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('ルート以外のディスクがマウントされていません');
    expect(r.out).toContain('--set ALLOW_BACKUP_SAME_DISK=yes');
    const ok = m.run(['--check', '--set', 'ALLOW_BACKUP_SAME_DISK=yes']);
    expect(ok.out).not.toContain('対応が必要');
    expect(ok.out).toContain('ルート以外のディスクがマウントされていません');
    // 許したときは、選んだ答えに合わせた文にする
    expect(ok.out).toContain('同じディスクに配置します（試し用）');
    expect(ok.out).not.toContain('別のディスクが必要です');
  });

  it('同じディスクに置く答えで導入した環境（.envに許す印）は、--set なしの --check も「試し用」の文にする', () => {
    m.put('mounts', '/ 100 41943040\n');
    m.put(
      'lsblk.out',
      'NAME="vda1" PKNAME="vda" TYPE="part" ROTA="0" SIZE="68719476736" MOUNTPOINT="/" MODEL=""\n',
    );
    expect(
      m.run(['--yes', '--set', `DATA_DIR=${m.data}`, '--set', 'ALLOW_BACKUP_SAME_DISK=yes']).status,
    ).toBe(2);
    const r = m.run(['--check']);
    expect(r.out).toContain('同じディスクに配置します（試し用）');
    expect(r.out).not.toContain('別のディスクが必要です');
  });

  it('メモリが割り当て4 GBの仮想マシン（約3.8 GB）なら警告しない。3 GBなら警告する', () => {
    m.put('meminfo', 'MemTotal:        3984000 kB\n');
    expect(m.run(['--check']).out).toContain('メモリ：');
    m.put('meminfo', 'MemTotal:        3000000 kB\n');
    expect(m.run(['--check']).out).toContain('メモリが');
  });

  it('Dockerがなく、必要なプログラムも不足しているとき、不足を1回の実行で列挙する', () => {
    m.cleanup();
    m = standard({ docker: false, ss: false, nvidia: false });
    // インストーラーがDockerを入れられないOS（docs/design/installer.md §14）
    m.put('os-release', 'ID=fedora\nVERSION_ID="41"\n');
    const r = m.run(['--check']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('次のプログラムが見つかりません：ss');
    expect(r.out).toContain('このOSには、インストーラーがDockerをインストールできません');
    expect(r.out).toContain('対応が必要な点が2件あります');
  });

  it('Composeが古いとき停止する。Dockerに権限がないときも停止する', () => {
    m.put('compose-version', '2.10.0\n');
    let r = m.run(['--check']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('Docker Composeが古いか、見つかりません（2.10.0。2.20以上が必要です）');

    // dockerグループに入っていて操作できないときは、Dockerが動いていないかもしれない（グループに導入しても直らない）
    m.put('compose-version', '2.40.0\n');
    m.put('docker-denied', '');
    m.put('user-groups', 'tester docker\n');
    m.put('proc-groups', 'tester docker\n');
    r = m.run(['--check']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('Dockerに接続できません');
    expect(r.out).toContain('sudo systemctl enable --now docker');
  });

  it('OSがLinuxのx86_64でなければ停止する', () => {
    m.put('uname-s', 'Darwin\n');
    const r = m.run(['--check']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('このOSには対応していません');
  });

  it('ホストのpcscdが動作しているとき停止し、停止する方法を示す。composeは呼ばれない', () => {
    m.put('active-units', 'pcscd.socket\n');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('sudo systemctl disable --now pcscd.socket pcscd.service');
    expect(m.called(/docker compose (build|up|run)/)).toBe(false);
    expect(existsSync(join(m.deploy, '.env'))).toBe(false);
  });

  it('ポートが使用されているとき停止し、使用しているプロセスを示す', () => {
    m.put(
      'ss.out',
      'LISTEN 0 4096 0.0.0.0:8730 0.0.0.0:* users:(("node",pid=812,fd=19))\n' +
        'LISTEN 0 4096 0.0.0.0:40772 0.0.0.0:*\n',
    );
    // ポートを指定したときは選び直さず、使われていれば止まる
    const r = m.run(['--check', '--set', 'HTTP_PORT=8730']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('ポート8730（画面）は、すでにnodeが使用しています');
    expect(r.out).toContain('--set HTTP_PORT=番号');
    // 全録のポートはホストに出さないので、同じマシンのMirakurun（40772）とは取り合わない
    expect(r.out).not.toContain('40772');
  });

  it('127.0.0.1で待ち受けるポートは、tailnetやLANのアドレスのみの待ち受けとは取り合わない（tailscale serve --tcp）', () => {
    const tsd = (port: number) =>
      `LISTEN 0 4096 100.64.0.1:${port} 0.0.0.0:* users:(("tailscaled",pid=7,fd=30))\n` +
      `LISTEN 0 4096 [fd7a:115c:a1e0::1]:${port} [::]:* users:(("tailscaled",pid=7,fd=31))\n`;
    m.put(
      'ss.out',
      tsd(40773) + tsd(40772) + tsd(40785) + 'LISTEN 0 128 192.0.2.10:40773 0.0.0.0:*\n',
    );
    let r = m.run(['--check']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('ポート40773（予約・視聴）は空いています');

    // 127.0.0.1で待ち受けられていれば、止まる
    m.put(
      'ss.out',
      tsd(40773) + 'LISTEN 0 128 127.0.0.1:40773 0.0.0.0:* users:(("mirakurun",pid=5,fd=9))\n',
    );
    r = m.run(['--check']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('ポート40773（予約・視聴）は、すでにmirakurunが使用しています');
  });

  it('画面は、LANから開くとき（0.0.0.0）はtailnetのアドレスの待ち受けとも取り合い、開かないとき（127.0.0.1）は取り合わない', () => {
    m.put('ss.out', 'LISTEN 0 4096 100.64.0.1:8730 0.0.0.0:* users:(("tailscaled",pid=7,fd=30))\n');
    let r = m.run(['--check']);
    expect(r.out).toContain('画面のポートに8731を提案します');
    r = m.run(['--check', '--set', 'LAN_ACCESS=no']);
    expect(r.out).toContain('ポート8730（画面）は空いています');
  });

  it('8730が使用されていて指定がなければ、空いている8731を提案する（停止する理由にしない）', () => {
    m.put('ss.out', 'LISTEN 0 4096 127.0.0.1:8730 0.0.0.0:* users:(("node",pid=812,fd=19))\n');
    const r = m.run(['--check']);
    expect(r.status).toBe(0);
    expect(r.out).toContain(
      'ポート8730は、ほかのプログラムが使用しているため、画面のポートに8731を提案します',
    );
    expect(r.out).toContain('ポート8731（画面）は空いています');
  });

  it('8731以降も使用されていれば、その次の空きを提案する。8731〜8740がすべてふさがっていれば停止する', () => {
    m.put(
      'ss.out',
      ['8730', '8731', '8732'].map((p) => `LISTEN 0 4096 0.0.0.0:${p} 0.0.0.0:*\n`).join(''),
    );
    expect(m.run(['--check']).out).toContain('画面のポートに8733を提案します');
    m.put(
      'ss.out',
      Array.from({ length: 11 }, (_, i) => `LISTEN 0 4096 0.0.0.0:${8730 + i} 0.0.0.0:*\n`).join(
        '',
      ),
    );
    const r = m.run(['--check']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('ポート8730（画面）は、すでに別のプログラムが使用しています');
  });

  it('検証用のコンテナが使用しているポートは、コンテナの名前で示す', () => {
    m.put(
      'ss.out',
      'LISTEN 0 4096 127.0.0.1:40773 0.0.0.0:* users:(("docker-proxy",pid=9,fd=4))\n',
    );
    m.put('all-ports', 'mirune-mirakc-verify 127.0.0.1:40773->40773/tcp\n');
    const r = m.run(['--check']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('すでにコンテナmirune-mirakc-verifyが使用しています');
  });

  it('Mirune自身が使用しているポートは、インストール済みの環境では停止する理由にしない', () => {
    m.put('ss.out', 'LISTEN 0 4096 0.0.0.0:8730 0.0.0.0:* users:(("docker-proxy",pid=9,fd=4))\n');
    m.put('own-ports', '0.0.0.0:8730->3000/tcp, [::]:8730->3000/tcp\n');
    m.put('mirune-containers', 'abc123\n');
    const r = m.run(['--check']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('ポート8730（画面）は、インストール済みのMiruneが使用しています');
    expect(r.out).toContain('インストール済みの環境です');
  });

  it('NVIDIAのGPUがあるのにContainer Toolkitがなく、入れられないOSなら停止する', () => {
    m.put('runtimes', '{"runc":{}}\n');
    m.put(
      'os-release',
      'ID=linuxmint\nID_LIKE="ubuntu debian"\nVERSION_ID="22"\nUBUNTU_CODENAME=noble\n',
    );
    const r = m.run(['--check']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('Container Toolkitが導入されていません');
  });

  it('警告のみのときは終了コード2（live-restoreが無効）', () => {
    m.put('live-restore', 'false\n');
    const r = m.run(['--check']);
    expect(r.status).toBe(2);
    expect(r.out).toContain('Dockerのlive-restoreが有効ではありません');
  });

  it('Dockerの保存場所の空きが20 GB未満なら停止する', () => {
    m.put('mounts', `/ 1 10000000\n${m.hdd} 2 2900000000\n`);
    const r = m.run(['--check']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('20 GB以上が必要です');
  });
});

describe('前提の確認の結果の見せ方', () => {
  const sections = (out: string): string[] => out.split('\n').filter((l) => l.startsWith('■ '));

  it('結論を先頭に出し、種類ごとのまとまりに件数を付け、問題のないものは最後に置く', () => {
    m = standard({ docker: false, nvidia: false });
    m.put('docker-denied', '');
    const r = m.run(['--check']);
    const out = r.out;
    const after = out.split('== 前提の確認\n')[1] ?? '';
    const first = after.split('\n').find((l) => l.trim() !== '');
    expect(first).toMatch(
      /^対応が必要な点はありません。インストールを開始すると、次の\d+件を導入します。/,
    );
    const s = sections(out);
    const order = ['このあと導入するもの', '問題なし'].map((h) =>
      s.findIndex((l) => l.includes(h)),
    );
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    for (const l of s) expect(l).toMatch(/（\d+件）$/);
    // 対応が必要なものがないときは、そのまとまりを出さない
    expect(out).not.toContain('■ 対応が必要');
    expect(out).toContain('導入には、管理者の権限（sudo）が必要です');
    expect(out).not.toContain('OK      ');
  });

  it('対応が必要なものは先頭のまとまりに出す', () => {
    m = standard({ docker: false, ss: false, nvidia: false });
    m.put('os-release', 'ID=fedora\nVERSION_ID="41"\n');
    const s = sections(m.run(['--check']).out);
    expect(s[0]).toMatch(/^■ 対応が必要（\d+件）$/);
  });

  it('幅を超える本文は、2行目以降を本文の位置まで字下げして折り返す（全角は2桁）', () => {
    m = standard({ docker: false, nvidia: false });
    m.put('docker-denied', '');
    const r = m.run(['--check'], '', { INSTALL_WIDTH: '40' });
    const lines = r.out.split('\n');
    const i = lines.findIndex((l) => l.startsWith('  ・Docker EngineとCompose'));
    expect(i).toBeGreaterThan(0);
    // 続きの行は字下げされ、箇条書きの印は付かない
    expect(lines[i + 1]).toMatch(/^ {4}\S/);
    const width = (s: string): number =>
      Array.from(s).reduce((n, c) => n + ((c.codePointAt(0) ?? 0) > 0x2e80 ? 2 : 1), 0);
    for (const l of lines) {
      if (l.startsWith('  ・') || l.startsWith('    '))
        expect(width(l)).toBeLessThanOrEqual(40 + 2);
    }
  });
});
