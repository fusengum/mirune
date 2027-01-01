import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeWslMachine, standard, standardSets, type Machine } from './harness';

/*
 * アンインストーラー（install/uninstall.sh）。インストーラーでインストールした環境を作ってから削除する。
 * 必ず削除するもの（コンテナ・ボリューム・イメージ、データベース、設定と作業データ、設定ファイル、tailscale serve）と、
 * 項目ごとに確かめてから削除するもの（録画、変換済み、バックアップ、Docker、Toolkit、リポジトリなど）。
 */

let m: Machine;

afterEach(() => {
  m.cleanup();
});

/** インストーラーでインストールし、録画とデータを置いた状態にする */
function installed(machine: Machine): void {
  const r = machine.run(['--yes', ...standardSets(machine)]);
  expect(r.status).toBe(0);
  for (const d of ['ring', 'archive', 'backup']) {
    writeFileSync(join(machine.hdd, 'mirune', d, 'file.bin'), 'x');
  }
  mkdirSync(join(machine.data, 'postgres'), { recursive: true });
  writeFileSync(join(machine.data, 'postgres', 'PG_VERSION'), '16\n');
  machine.put('mirune-names', 'mirune-web-1\nmirune-worker-1\n');
  machine.put('mirune-containers', 'c1\nc2\n');
  machine.put('all-containers', 'c1\nc2\n');
  machine.put('images', 'mirune-web:dev\nmirune-worker:nvidia\nmirune-mirakc:dev\npostgres:16\n');
  machine.put(
    'serve-status',
    'https://machine.example.ts.net (tailnet only)\n|-- / proxy http://127.0.0.1:8730\n',
  );
}

describe('アンインストール', () => {
  beforeEach(() => {
    m = standard();
    installed(m);
  });

  it('--dry-runは一覧のみを出し、何も削除しない', () => {
    const r = m.uninstall(['--dry-run']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('必ず削除するもの（Miruneの環境）');
    expect(r.out).toContain('コンテナ：2個（mirune-web-1 mirune-worker-1）');
    expect(r.out).toContain(
      'イメージ：3個（mirune-web:dev mirune-worker:nvidia mirune-mirakc:dev）',
    );
    expect(r.out).toContain(`設定と作業データ：${m.data}`);
    expect(r.out).toContain('tailscale serveの設定（httpsの443 → 127.0.0.1:8730）');
    expect(r.out).toMatch(/残す {4}recordings {2}全録の録画/);
    expect(r.out).toContain('--dry-runのため、何も変更していません');
    expect(existsSync(join(m.deploy, '.env'))).toBe(true);
    expect(m.called(/^docker (compose .*down|image rm|rm )/)).toBe(false);
  });

  it('マシンの名前が一致しなければ何も削除しない', () => {
    const r = m.uninstall([], 'n\nn\nn\nn\nother\n');
    expect(r.status).toBe(1);
    expect(r.out).toContain('このマシンの名前をそのまま入力してください：testhost');
    expect(r.out).toContain('何も変更せずに終了します');
    expect(existsSync(join(m.deploy, '.env'))).toBe(true);
  });

  it('必ず削除するものを削除し、録画・変換済み・バックアップは答えなければ残す', () => {
    // 確かめる項目：recordings archive backup build-cache repository（smoke-imageとdockerとtoolkitはない）
    const r = m.uninstall([], '\n\n\n\n\ntesthost\n');
    expect(r.out).toContain('アンインストールが終わりました');
    expect(r.status).toBe(0);
    expect(m.called(/^sudo tailscale serve --https=443 off$/)).toBe(true);
    expect(m.called(/^docker compose --profile \* down --volumes --remove-orphans$/)).toBe(true);
    expect(
      m.called(/^docker image rm -f mirune-web:dev mirune-worker:nvidia mirune-mirakc:dev$/),
    ).toBe(true);
    expect(m.called(/builder prune/)).toBe(false);
    expect(existsSync(join(m.deploy, '.env'))).toBe(false);
    expect(existsSync(join(m.deploy, 'compose.local.yml'))).toBe(false);
    expect(existsSync(join(m.deploy, '.install-state'))).toBe(false);
    expect(existsSync(join(m.deploy, '.update-state'))).toBe(false);
    expect(existsSync(m.data)).toBe(false);
    for (const d of ['ring', 'archive', 'backup']) {
      expect(existsSync(join(m.hdd, 'mirune', d, 'file.bin'))).toBe(true);
    }
    expect(existsSync(m.repo)).toBe(true);
  });

  it('答えたもののみ削除する（録画と変換済みは削除し、バックアップは残す）', () => {
    const r = m.uninstall([], 'y\ny\nn\nn\nn\ntesthost\n');
    expect(r.status).toBe(0);
    expect(existsSync(join(m.hdd, 'mirune', 'ring'))).toBe(false);
    expect(existsSync(join(m.hdd, 'mirune', 'archive'))).toBe(false);
    expect(existsSync(join(m.hdd, 'mirune', 'backup', 'file.bin'))).toBe(true);
    expect(r.out).toContain(`${m.hdd}/mirune/backup は残しました`);
  });

  it('--yesは、確認する項目を --withで指定したもののみ削除する', () => {
    const r = m.uninstall(['--yes', '--with', 'backup,build-cache']);
    expect(r.status).toBe(0);
    expect(existsSync(join(m.hdd, 'mirune', 'backup'))).toBe(false);
    expect(existsSync(join(m.hdd, 'mirune', 'ring', 'file.bin'))).toBe(true);
    expect(m.called(/^docker builder prune -af$/)).toBe(true);
    const bad = m.uninstall(['--yes', '--with', 'everything']);
    expect(bad.status).toBe(1);
    expect(bad.out).toContain('知らない項目です：everything');
  });

  it('データの置き場の中にある録画は、残すと答えればデータの置き場ごと削除せずに残す', () => {
    m.cleanup();
    m = standard();
    // 録画・変換済み・バックアップを、データの置き場の下に置いたインストール（バックアップは別のディスクが要るのでhdd）
    const r0 = m.run([
      '--yes',
      '--set',
      `DATA_DIR=${m.data}`,
      '--set',
      `RING_ROOT=${m.data}/ring`,
      '--set',
      `ARCHIVE_ROOT=${m.data}/archive`,
      '--set',
      `BACKUP_ROOT=${m.hdd}/backup`,
    ]);
    expect([0, 2]).toContain(r0.status);
    writeFileSync(join(m.data, 'ring', 'r.bin'), 'x');
    writeFileSync(join(m.data, 'archive', 'a.bin'), 'x');
    const r = m.uninstall(['--yes']);
    expect(r.status).toBe(0);
    expect(existsSync(join(m.data, 'ring', 'r.bin'))).toBe(true);
    expect(existsSync(join(m.data, 'archive', 'a.bin'))).toBe(true);
    expect(existsSync(join(m.data, 'mirakc-a'))).toBe(false);
    expect(existsSync(join(m.data, 'logs'))).toBe(false);
  });

  it('DockerとToolkitは、入っていれば項目に出て、選択したときのみaptでアンインストールする。ほかのコンテナがあれば知らせる', () => {
    m.put('pkgs', 'docker-ce\ndocker-compose-plugin\nnvidia-container-toolkit\n');
    m.put('all-containers', 'c1\nc2\nc3\n');
    let r = m.uninstall(['--dry-run']);
    expect(r.out).toContain(
      'Docker EngineとCompose（docker-ce docker-compose-plugin。Mirune以外のコンテナ1個とイメージ1個も削除されます）',
    );
    expect(r.out).toContain('NVIDIA Container Toolkit（nvidia-container-toolkit）');
    // 確認の文は「…（…）を」で終わり、文が崩れない
    r = m.uninstall([], 'n\nn\nn\nn\nn\ny\ny\n');
    expect(r.out).toContain(
      'Docker EngineとCompose（docker-ce docker-compose-plugin。Mirune以外のコンテナ1個とイメージ1個も削除されます）をアンインストールしますか？',
    );
    r = m.uninstall(['--yes', '--with', 'docker,nvidia-toolkit']);
    expect(r.status).toBe(0);
    expect(m.called(/^apt-get purge -y docker-ce docker-compose-plugin$/)).toBe(true);
    expect(m.called(/^apt-get purge -y nvidia-container-toolkit$/)).toBe(true);
  });

  it('Miruneのcomposeが使用するpostgresとredisのイメージも削除する。ほかのコンテナが使用するものは消さない', () => {
    m.put('images', 'mirune-web:dev\npostgres:16\nredis:7\nubuntu:24.04\n');
    m.put('compose-images', 'mirune-web:dev\npostgres:16\nredis:7\n');
    m.put('others-images', 'redis:7|other\nmirune-web:dev|mirune\n');
    const dry = m.uninstall(['--dry-run']);
    expect(dry.out).toContain('イメージ：2個（mirune-web:dev postgres:16）');
    const r = m.uninstall(['--yes']);
    expect(r.status).toBe(0);
    expect(m.called(/^docker image rm -f mirune-web:dev postgres:16$/)).toBe(true);
  });

  it('インストーラーが作成した親のディレクトリは、空なら削除する。中身があれば残す', () => {
    // 記録は、インストールで作ったディレクトリ（置き場の親）
    const rec = readFileSync(join(m.deploy, '.install-state', 'created-dirs'), 'utf8');
    expect(rec).toContain(join(m.hdd, 'mirune'));
    const r = m.uninstall(['--yes', '--with', 'recordings,archive,backup']);
    expect(r.status).toBe(0);
    expect(existsSync(join(m.hdd, 'mirune'))).toBe(false);
    expect(existsSync(m.hdd)).toBe(true);
  });

  it('「データ」の欄は、子（データの置き場の下の録画など）を先に、親をあとに出す', () => {
    m.cleanup();
    m = standard();
    const r0 = m.run([
      '--yes',
      '--set',
      `DATA_DIR=${m.data}`,
      '--set',
      `RING_ROOT=${m.data}/ring`,
      '--set',
      `ARCHIVE_ROOT=${m.data}/archive`,
      '--set',
      `BACKUP_ROOT=${m.hdd}/backup`,
    ]);
    expect([0, 2]).toContain(r0.status);
    const r = m.uninstall(['--yes', '--with', 'recordings,archive']);
    expect(r.status).toBe(0);
    const at = (p: string) => r.out.indexOf(`  ${p} を削除しました。`);
    expect(at(`${m.data}/ring`)).toBeGreaterThan(-1);
    expect(at(`${m.data}/ring`)).toBeLessThan(at(m.data));
    expect(at(`${m.data}/archive`)).toBeLessThan(at(m.data));
  });

  it('置き場の親に、ほかの中身があれば残す', () => {
    writeFileSync(join(m.hdd, 'mirune', 'keep.txt'), 'x');
    const r = m.uninstall(['--yes', '--with', 'recordings,archive,backup']);
    expect(r.status).toBe(0);
    expect(existsSync(join(m.hdd, 'mirune', 'keep.txt'))).toBe(true);
  });

  it('リポジトリを選択できば、最後にリポジトリも削除する', () => {
    const r = m.uninstall(['--yes', '--with', 'repository']);
    expect(r.status).toBe(0);
    expect(existsSync(m.repo)).toBe(false);
  });

  it('置き場の指定がシステムのディレクトリなら削除しない', () => {
    writeFileSync(join(m.deploy, '.env'), 'MIRUNE_DATA_DIR=/var\nMIRUNE_RING_ROOT=/usr\n');
    const r = m.uninstall(['--yes', '--with', 'recordings']);
    expect(r.out).toContain('/var は削除しません');
    expect(r.out).toContain('/usr は削除しません');
    expect(r.status).toBe(2);
  });
});

describe('dockerグループにログインし直す前', () => {
  beforeEach(() => {
    m = standard();
    installed(m);
    // Dockerはあるが、いまのプロセスには権限がない（dockerグループには入っている）
    m.put('docker-denied', '');
    m.put('user-groups', 'tester docker\n');
    m.put('proc-groups', 'tester\n');
  });

  it('グループを付けて実行し直し、コンテナとイメージを見つける', () => {
    const r = m.uninstall(['--dry-run']);
    expect(r.status).toBe(0);
    expect(m.called(/^sg docker$/)).toBe(true);
    expect(r.out).toContain('コンテナ：2個');
    expect(r.out).not.toContain('Dockerに接続できないため');
  });

  it('dockerグループに入っていなくて接続できないときは、本番では何も削除せずに停止する（--dry-runは一覧を出す）', () => {
    m.put('user-groups', 'tester\n');
    const dry = m.uninstall(['--dry-run']);
    expect(dry.status).toBe(0);
    expect(dry.out).toContain('停止します');
    const r = m.uninstall(['--yes']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('Dockerに接続できません');
    expect(existsSync(m.data)).toBe(true);
    expect(existsSync(join(m.deploy, '.env'))).toBe(true);
  });

  it('--footprintも、グループを付けて実行し直す', () => {
    const r = m.run(['--footprint']);
    expect(m.called(/^sg docker$/)).toBe(true);
    expect(r.out).not.toContain('Dockerに接続できないため');
  });
});

describe('tailscale serveの行き先', () => {
  it('.envのMIRUNE_HTTP_PORTのポートに向いていれば外す', () => {
    m = standard();
    expect(m.run(['--yes', ...standardSets(m, { HTTP_PORT: '8800' })]).status).toBe(0);
    m.put(
      'serve-status',
      'https://machine.example.ts.net (tailnet only)\n|-- / proxy http://127.0.0.1:8800\n',
    );
    const r = m.uninstall(['--dry-run']);
    expect(r.out).toContain('tailscale serveの設定（httpsの443 → 127.0.0.1:8800）');
  });

  it('前のバージョンのMIRUNE_WEB_PORTのポートに向いたものも外す', () => {
    m = standard();
    expect(m.run(['--yes', ...standardSets(m)]).status).toBe(0);
    writeFileSync(
      join(m.deploy, '.env'),
      `${readFileSync(join(m.deploy, '.env'), 'utf8')}MIRUNE_WEB_PORT=3100\n`,
    );
    m.put(
      'serve-status',
      'https://machine.example.ts.net (tailnet only)\n|-- / proxy http://127.0.0.1:3100\n',
    );
    const r = m.uninstall(['--dry-run']);
    expect(r.out).toContain('tailscale serveの設定（httpsの443 → 127.0.0.1:3100）');
  });

  it('Miruneの行き先でなければ（別のポート）、触らない', () => {
    m = standard();
    expect(m.run(['--yes', ...standardSets(m)]).status).toBe(0);
    m.put(
      'serve-status',
      'https://machine.example.ts.net (tailnet only)\n|-- / proxy http://127.0.0.1:9999\n',
    );
    const r = m.uninstall(['--dry-run']);
    expect(r.out).not.toContain('tailscale serveの設定（');
  });
});

describe('Windows（WSL2）のdistroの中', () => {
  it('tailscale serveはWindows側に任せ、distroの中では外さない', () => {
    m = makeWslMachine();
    installed(m);
    const r = m.uninstall(['--yes']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('Windows側のアンインストーラーが解除します');
    expect(m.called(/serve --https=443 off/)).toBe(false);
  });
});
