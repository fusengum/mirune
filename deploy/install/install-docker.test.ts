import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeWslMachine, listTree, standard, standardSets, type Machine } from './harness';

/*
 * インストーラー（install.sh）の流れ：DockerとCompose、dockerグループ、NVIDIA Container Toolkitを入れる（docs/design/installer.md §14）。
 * apt-get、curl、gpg、usermod、sg、nvidia-ctk、systemctlは作り物（harness.ts）。作り物のapt-getは、docker-ceを入れると
 * 作り物のdockerを置き、nvidia-container-toolkitを入れると作り物のnvidia-ctkを置く。/etc の書き先はfsroot/ の下。
 */

let m: Machine;

afterEach(() => {
  m.cleanup();
});

const ENGINE_PKGS =
  'docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin';

const fsFile = (rel: string) => join(m.fsroot, rel);
const read = (rel: string) => readFileSync(fsFile(rel), 'utf8');

/** 本物のdocker-ceは、dockerグループのないプロセスから操作できない（ソケットがroot:docker） */
function noDocker(opts: { nvidia?: boolean } = {}): Machine {
  const mm = standard({ docker: false, nvidia: opts.nvidia ?? false });
  mm.put('docker-denied', '');
  return mm;
}

describe('Dockerがない（Ubuntu 24.04）', () => {
  it('--yesで、Docker公式の配布元から入れ、dockerグループに導入して、sgで実行し直して最後まで進む', () => {
    m = noDocker();
    const r = m.run(['--yes', ...standardSets(m)]);
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain('Docker EngineとCompose（Docker公式の配布元から');
    expect(r.out).toContain('ユーザー（tester）をdockerグループに追加します');
    expect(r.out).toContain('dockerグループのユーザーは、管理者と同じ権限でDockerを操作できます');

    // 配布元の登録（Miruneの印つき）、live-restore、パッケージ、起動、グループ
    expect(read('etc/apt/keyrings/docker.asc')).toContain('FAKE DOCKER KEY');
    const list = read('etc/apt/sources.list.d/docker.list');
    expect(list).toContain('# Miruneのインストーラーが置きました');
    expect(list).toContain(
      'deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable',
    );
    expect(JSON.parse(read('etc/docker/daemon.json'))).toEqual({ 'live-restore': true });
    expect(m.called(/^curl -fsSL https:\/\/download\.docker\.com\/linux\/ubuntu\/gpg$/)).toBe(true);
    expect(m.called(/^apt-get update -q$/)).toBe(true);
    expect(m.called(new RegExp(`^apt-get install -y ${ENGINE_PKGS}$`))).toBe(true);
    expect(m.called(/^sudo env DEBIAN_FRONTEND=noninteractive apt-get install/)).toBe(true);
    expect(m.called(/^systemctl enable --now docker\.service$/)).toBe(true);
    expect(m.called(/^usermod -aG docker tester$/)).toBe(true);
    // daemon.jsonは、Dockerを導入する前に置く（導入した直後に起動するdockerdから効く）
    const calls = m.calls();
    const putDaemon = calls.findIndex((l) => /^install -D .*etc\/docker\/daemon\.json$/.test(l));
    const aptInstall = calls.findIndex((l) => l.startsWith('apt-get install'));
    expect(putDaemon).toBeGreaterThanOrEqual(0);
    expect(putDaemon).toBeLessThan(aptInstall);

    // 実行し直したあとは、Dockerがある状態で前提を確かめ、ビルド・起動まで進む
    expect(r.out).toContain('前提の確認から、インストーラーを再実行します');
    expect(m.called(/^sg docker$/)).toBe(true);
    expect(r.out).toContain('Docker Engine 29.1.0');
    expect(r.out).toContain('Docker Compose 2.40.0');
    expect(m.called(/^docker compose .*up -d --wait --no-deps postgres redis$/)).toBe(true);
    // 2回目は入れない（apt-get installは1回）
    expect(calls.filter((l) => l.startsWith('apt-get install')).length).toBe(1);
  });

  it('Debian 12では、Debianの配布元を登録する', () => {
    m = noDocker();
    m.put('os-release', 'ID=debian\nVERSION_ID="12"\nVERSION_CODENAME=bookworm\n');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect([0, 2]).toContain(r.status);
    expect(read('etc/apt/sources.list.d/docker.list')).toContain(
      'https://download.docker.com/linux/debian bookworm stable',
    );
    expect(m.called(/^curl -fsSL https:\/\/download\.docker\.com\/linux\/debian\/gpg$/)).toBe(true);
  });

  it('答えの指定（相対のパス）は、実行し直したあとも読める', () => {
    m = noDocker();
    const lines = standardSets(m).filter((a) => a !== '--set');
    writeFileSync(join(m.root, 'answers.env'), `${lines.join('\n')}\nINSTALL_DOCKER=yes\n`);
    const r = m.run(['--yes', '--answers', 'answers.env']);
    expect([0, 2]).toContain(r.status);
    expect(m.called(new RegExp(`^apt-get install -y ${ENGINE_PKGS}$`))).toBe(true);
    expect(r.out).toContain('Docker Engine 29.1.0');
  });

  it('対話で断ると、何も入れずに停止する', () => {
    m = noDocker();
    const r = m.run(standardSets(m), 'n\n');
    expect(r.status).toBe(1);
    expect(r.out).toContain(
      'Docker EngineとCompose（Docker公式の配布元から）を導入し、ユーザー（tester）をdockerグループに追加します。よいですか？（yes / no） [Y/n]',
    );
    expect(r.out).toContain('Dockerを準備せずに終了します');
    expect(m.called(/^apt-get|^usermod|^curl .*docker/)).toBe(false);
    expect(existsSync(m.fsroot)).toBe(false);
  });

  it('--yesでも、INSTALL_DOCKER=noなら入れずに停止する', () => {
    m = noDocker();
    const r = m.run(['--yes', '--set', 'INSTALL_DOCKER=no', ...standardSets(m)]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('Dockerを準備せずに終了します');
    expect(m.called(/^apt-get/)).toBe(false);
  });

  it('--checkと--dry-runは、導入するものを示すのみで、何も入れない', () => {
    m = noDocker();
    let r = m.run(['--check']);
    expect(r.status).toBe(2); // GPUがない警告
    expect(r.out).toContain('Docker EngineとCompose');
    expect(r.out).toContain('インストールを開始すると、次の');
    expect(m.called(/^sudo |^apt-get|^curl .*docker/)).toBe(false);

    r = m.run(['--dry-run', '--yes', ...standardSets(m)]);
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain(`sudo apt-get install -y ${ENGINE_PKGS}`);
    expect(r.out).toContain('sudo usermod -aG docker tester');
    expect(m.called(/^sudo |^apt-get|^usermod/)).toBe(false);
    expect(existsSync(m.fsroot)).toBe(false);
    expect(listTree(m.deploy).some((p) => p.endsWith('.env'))).toBe(false);
  });

  it('/etc/docker/daemon.jsonがすでにあれば触らない。配布元が登録済みなら登録し直さない', () => {
    m = noDocker();
    mkdirSync(fsFile('etc/docker'), { recursive: true });
    mkdirSync(fsFile('etc/apt/sources.list.d'), { recursive: true });
    writeFileSync(fsFile('etc/docker/daemon.json'), '{"data-root": "/srv/docker"}\n');
    writeFileSync(
      fsFile('etc/apt/sources.list.d/docker.sources'),
      'Types: deb\nURIs: https://download.docker.com/linux/ubuntu\nSuites: noble\n',
    );
    const r = m.run(['--yes', ...standardSets(m)]);
    expect([0, 2]).toContain(r.status);
    expect(read('etc/docker/daemon.json')).toBe('{"data-root": "/srv/docker"}\n');
    expect(r.out).toContain('すでにあるため変更しません');
    expect(r.out).toContain('Dockerの配布元は、登録されています');
    expect(existsSync(fsFile('etc/apt/sources.list.d/docker.list'))).toBe(false);
    expect(m.called(/^curl .*download\.docker\.com/)).toBe(false);
  });

  it('配布元の鍵を取れなければ停止する', () => {
    m = noDocker();
    m.put('fail-curl-docker', '');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('Dockerの配布元の鍵を取得できませんでした');
    expect(m.called(/^apt-get install/)).toBe(false);
  });

  it('apt-getが失敗したら停止する（実行し直さない）', () => {
    m = noDocker();
    m.put('fail-apt', '');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('パッケージの一覧を取得できませんでした');
    expect(m.called(/^sg /)).toBe(false);
  });

  it('導入したあとのアンインストーラーの一覧に、インストーラーが導入したものと出る', () => {
    m = noDocker();
    m.run(['--yes', ...standardSets(m)]);
    const r = m.uninstall(['--dry-run']);
    expect(r.out).toContain('Docker EngineとCompose（docker-ce');
    expect(r.out).toContain('Miruneのインストーラーが導入したものです');
  });
});

describe('入っているDockerは置き換えない', () => {
  it('docker.ioとdocker-compose-v2が入っていて、足りていれば、そのまま使用する', () => {
    m = standard({ nvidia: false });
    m.put('pkgs', 'docker.io\ndocker-compose-v2\n');
    m.put('docker-version', '27.5.1\n');
    m.put('compose-version', '2.24.6\n');
    const r = m.run(['--check']);
    expect(r.out).toContain('Docker Engine 27.5.1');
    expect(r.out).toContain('Docker Compose 2.24.6');
    expect(r.out).not.toContain('このあと導入するもの');
  });

  it('docker.ioでComposeが足りなければ、置き換えずに案内して停止する', () => {
    m = standard({ nvidia: false });
    m.put('pkgs', 'docker.io\n');
    m.put('compose-version', '');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(1);
    expect(r.out).toContain(
      '標準のDocker（docker.io）が導入されているため、インストーラーは置き換えません',
    );
    expect(r.out).toContain('sudo apt-get install docker-compose-v2');
    expect(m.called(/^apt-get/)).toBe(false);
  });

  it('dockerのコマンドがなくても、競合するパッケージ（containerd）があれば入れない', () => {
    m = standard({ docker: false, nvidia: false });
    m.put('pkgs', 'containerd\nrunc\n');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('Dockerと競合するパッケージ（containerd runc）が導入されています');
    expect(m.called(/^apt-get/)).toBe(false);
  });

  it('Composeが古く、Docker公式のdocker-ceなら、Composeのプラグインのみを追加する（Dockerは起動し直さない）', () => {
    m = standard({ nvidia: false });
    m.put('pkgs', 'docker-ce\ndocker-compose-plugin\n');
    m.put('compose-version', '2.10.0\n');
    m.put('user-groups', 'tester docker\n');
    m.put('proc-groups', 'tester docker\n');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain('Docker Composeのプラグイン（Docker公式の配布元から。いま：2.10.0');
    expect(m.called(/^apt-get install -y docker-compose-plugin docker-buildx-plugin$/)).toBe(true);
    expect(m.called(/^systemctl (enable|restart|reload) docker/)).toBe(false);
    expect(m.called(/^usermod/)).toBe(false);
    // dockerグループの権限のあるプロセスなので、sgを使わずに実行し直す
    expect(m.called(/^sg /)).toBe(false);
    expect(r.out).toContain('Docker Compose 2.40.0');
  });

  it('Docker Engineが古ければ、更新せずに停止する', () => {
    m = standard({ nvidia: false });
    m.put('pkgs', 'docker-ce\n');
    m.put('docker-version', '20.10.24\n');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('導入されているDockerは、インストーラーが更新しません');
    expect(m.called(/^apt-get/)).toBe(false);
  });

  it('対象でないOS（Ubuntuの短期のリリース）では入れない', () => {
    m = standard({ docker: false, nvidia: false });
    m.put('os-release', 'ID=ubuntu\nVERSION_ID="25.10"\nUBUNTU_CODENAME=questing\n');
    const r = m.run(['--check']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('このOSには、インストーラーがDockerをインストールできません');
  });

  it('Windows（WSL2）では入れず、Windows側のインストーラーを案内する', () => {
    m = makeWslMachine({ docker: false });
    const r = m.run(['--check']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('Windows側のインストーラーをもう一度実行すると導入されます');
    expect(r.out).not.toContain('このあと導入するもの');
  });
});

describe('dockerグループ', () => {
  it('Dockerはあるが、このユーザーが操作できない（グループに入っていない）なら、導入してsgで実行し直す', () => {
    m = standard({ nvidia: false });
    m.put('docker-denied', '');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain(
      'ユーザー（tester）をdockerグループに追加します（現在はこのユーザーでDockerを操作できません）',
    );
    expect(m.called(/^usermod -aG docker tester$/)).toBe(true);
    expect(m.called(/^apt-get/)).toBe(false);
    expect(m.called(/^sg docker$/)).toBe(true);
    expect(r.out).toContain('Docker Engine 29.1.0');
  });

  it('グループに入っていて、ログインし直す前の状態なら、何も入れずにsgで実行し直す', () => {
    m = standard({ nvidia: false });
    m.put('docker-denied', '');
    m.put('user-groups', 'tester docker\n');
    const r = m.run(['--check']);
    expect(r.out).toContain('再度ログインする前の状態です');
    expect(m.called(/^sg docker$/)).toBe(true);
    expect(m.called(/^usermod/)).toBe(false);
    expect(r.out).toContain('Docker Engine 29.1.0');
  });
});

describe('NVIDIA Container Toolkit', () => {
  const noToolkit = () => {
    const mm = standard();
    mm.put('runtimes', '{"runc":{}}\n');
    return mm;
  };

  it('ないときは、NVIDIA公式の配布元から入れ、Dockerに登録して再読み込みする（再起動しない）', () => {
    m = noToolkit();
    const r = m.run(['--yes', ...standardSets(m)]);
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain('NVIDIA Container Toolkit（NVIDIA公式の配布元から');
    expect(read('usr/share/keyrings/nvidia-container-toolkit-keyring.gpg')).toContain(
      'FAKE NVIDIA KEY',
    );
    const list = read('etc/apt/sources.list.d/nvidia-container-toolkit.list');
    expect(list).toContain('# Miruneのインストーラーが置きました');
    expect(list).toContain(
      'deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://nvidia.github.io/libnvidia-container/stable/deb/$(ARCH) /',
    );
    expect(m.called(/^gpg --dearmor$/)).toBe(true);
    expect(m.called(/^apt-get install -y nvidia-container-toolkit$/)).toBe(true);
    expect(m.called(/^nvidia-ctk runtime configure --runtime=docker$/)).toBe(true);
    expect(m.called(/^systemctl reload docker\.service$/)).toBe(true);
    expect(m.called(/^systemctl restart/)).toBe(false);
    expect(r.out).toContain('Dockerは再読み込みのみで、再起動していません');
    // 実行し直したあとはToolkitがあり、GPUの動作確認を通ってnvidiaの形で入る
    expect(r.out).toContain('（Container Toolkitあり）');
    expect(m.called(/^docker run --rm --gpus all ubuntu:24\.04 nvidia-smi -L$/)).toBe(true);
    expect(readFileSync(join(m.deploy, '.env'), 'utf8')).toContain('MIRUNE_WORKER_FLAVOR=nvidia');
  });

  it('Dockerもないときは、DockerとToolkitを1回のaptで導入する', () => {
    m = noDocker({ nvidia: true });
    const r = m.run(['--yes', ...standardSets(m)]);
    expect([0, 2]).toContain(r.status);
    expect(
      m.called(new RegExp(`^apt-get install -y ${ENGINE_PKGS} nvidia-container-toolkit$`)),
    ).toBe(true);
    expect(m.calls().filter((l) => l.startsWith('apt-get install')).length).toBe(1);
    // dockerを起動してから登録する
    const calls = m.calls();
    expect(calls.findIndex((l) => l.startsWith('systemctl enable'))).toBeLessThan(
      calls.findIndex((l) => l.startsWith('nvidia-ctk runtime configure')),
    );
  });

  it('断ると、入れずに停止し、GPUを使用しない指定を案内する。GPU=noneなら聞かない', () => {
    m = noToolkit();
    let r = m.run(['--yes', '--set', 'INSTALL_NVIDIA_TOOLKIT=no', ...standardSets(m)]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('NVIDIA Container Toolkitを導入せずに終了します');
    expect(r.out).toContain('--set GPU=none');
    expect(m.called(/^apt-get/)).toBe(false);

    r = m.run(['--check', '--set', 'GPU=none']);
    expect(r.out).not.toContain('このあと導入するもの');
    expect(r.out).toContain('GPUを使用しない指定のため進めます');
  });

  it('GPUはあるがドライバがないときは、ドライバを導入せずに警告する（Toolkitも入れない）', () => {
    m = standard({ nvidia: false });
    const pci = join(m.sys, 'sys', 'bus', 'pci', 'devices', '0000:01:00.0');
    mkdirSync(pci, { recursive: true });
    writeFileSync(join(pci, 'vendor'), '0x10de\n');
    writeFileSync(join(pci, 'class'), '0x030000\n');
    const r = m.run(['--check']);
    expect(r.status).toBe(2);
    expect(r.out).toContain('NVIDIAのGPUがありますが、ドライバが導入されていません');
    expect(r.out).toContain('インストーラーはドライバを導入しません');
    expect(r.out).not.toContain('GPUが見つかりません');
    expect(r.out).not.toContain('このあと導入するもの');
  });
});
