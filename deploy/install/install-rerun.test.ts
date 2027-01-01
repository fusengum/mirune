import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { envOf, envValue, listTree, standard, standardSets, type Machine } from './harness';

/*
 * インストーラー（install.sh）の流れ：インストール済みの環境への再実行、--dry-run、--regenerate-compose、--footprint。
 * 本物のdockerやデバイスは使わず、PATHを作り物の置き場だけにして確かめる（作り物はharness.ts）。
 * 実際のdocker composeに通す試験はcompose.test.ts。
 */

let m: Machine;

afterEach(() => {
  m.cleanup();
});

describe('インストール済みの環境', () => {
  const sets = (mm: Machine) => ['--yes', ...standardSets(mm)];

  beforeEach(() => {
    m = standard();
    expect(m.run(sets(m)).status).toBe(0);
  });

  const mtimes = () =>
    Object.fromEntries(
      [
        '.env',
        'compose.local.yml',
        '.install-state/answers.env',
        '.install-state/devices.txt',
        '.install-state/version',
      ].map((f) => [f, statSync(join(m.deploy, f)).mtimeMs]),
    );

  it('同じ答えでもう一度実行しても、ファイルを1つも書き換えず、終了コード0', () => {
    const before = mtimes();
    const envBefore = envOf(m);
    m.put('calls.log', '');
    const r = m.run(sets(m));
    expect(r.status).toBe(0);
    expect(r.out).toContain('インストール済みです。更新は ./update/update.sh で行います');
    expect(mtimes()).toEqual(before);
    expect(envOf(m)).toBe(envBefore);
    // 起動もビルドもしない。ディレクトリも作り直さない
    expect(m.called(/docker compose (build|up|run)/)).toBe(false);
    expect(m.called(/^sudo /)).toBe(false);
  });

  it('手順書どおり.envの待ち受けのアドレスとポートを手動で変更しても、再実行で前回の答えに戻さない', () => {
    const env = readFileSync(join(m.deploy, '.env'), 'utf8');
    writeFileSync(
      join(m.deploy, '.env'),
      `${env}MIRUNE_HTTP_ADDRESS=127.0.0.1\nMIRUNE_HTTP_PORT=8745\n`,
    );
    const before = readFileSync(join(m.deploy, '.env'), 'utf8');
    const r = m.run(sets(m));
    expect(r.status).toBe(0);
    expect(envValue(m, 'MIRUNE_HTTP_ADDRESS')).toBe('127.0.0.1');
    expect(envValue(m, 'MIRUNE_HTTP_PORT')).toBe('8745');
    expect(readFileSync(join(m.deploy, '.env'), 'utf8')).toBe(before);
    // 特定のアドレスも、0.0.0.0に戻さない
    writeFileSync(
      join(m.deploy, '.env'),
      before.replace('MIRUNE_HTTP_ADDRESS=127.0.0.1', 'MIRUNE_HTTP_ADDRESS=192.0.2.10'),
    );
    m.run(sets(m));
    expect(envValue(m, 'MIRUNE_HTTP_ADDRESS')).toBe('192.0.2.10');
    // 書いていない項目は既定（LANから開く）に戻る
    writeFileSync(join(m.deploy, '.env'), before.replace('MIRUNE_HTTP_ADDRESS=127.0.0.1\n', ''));
    m.run(sets(m));
    expect(envValue(m, 'MIRUNE_HTTP_ADDRESS')).toBeUndefined();
  });

  it('インストール済みなら、質問なし（--yesなし）で実行しても、現在の設定をそのまま使用する', () => {
    const r = m.run([]);
    expect(r.status).toBe(0);
    expect(r.out).toContain('インストール済みの環境のため、質問はせず');
  });

  it('秘密を引き継ぎ、compose.local.ymlの差分を見せるが、起動しない', () => {
    const secret = envValue(m, 'POSTGRES_PASSWORD');
    // 新しいチューナーが付いた（px4_drv）
    writeFileSync(join(m.dev, 'dev', 'px4video0'), '');
    m.put('major-px4video0', 'f4\n');
    m.put('calls.log', '');
    // 新しい重ねのconfig-hashが、いまの重ねと違う
    m.put('hash-new', 'hashB\n');
    const r = m.run(sets(m));
    expect(r.status).toBe(2);
    expect(r.out).toContain('検出したデバイスが、前回と変更されています');
    expect(r.out).toContain('compose.local.ymlの変更');
    expect(r.out).toContain(
      '全録（mirakc-a）の定義が変更されます。反映は ./update/update.sh で行ってください',
    );
    expect(envValue(m, 'POSTGRES_PASSWORD')).toBe(secret);
    expect(r.out).not.toContain(secret ?? 'x');
    expect(readFileSync(join(m.deploy, 'compose.local.yml'), 'utf8')).toContain('/dev/px4video0');
    expect(m.called(/docker compose (build|up|run)/)).toBe(false);
  });

  it('コンテナの削除・データの削除に当たるコマンドを、どの場合も呼ばない', () => {
    writeFileSync(join(m.dev, 'dev', 'px4video0'), '');
    m.put('major-px4video0', 'f4\n');
    m.run([...sets(m), '--reconfigure', '--set', `RING_ROOT=${m.hdd}/other/ring`]);
    const log = m.calls().join('\n');
    expect(log).not.toMatch(/\bdown\b|docker rm|\brm -rf| -v\b|--volumes/);
  });

  it('置き場の変更（--reconfigure）では、中身を移さないと案内し、値の変化を1行ずつ見せる', () => {
    const r = m.run([...sets(m), '--reconfigure', '--set', `RING_ROOT=${m.hdd}/other/ring`]);
    expect(r.out).toContain('ディレクトリの中身は移動しません');
    expect(r.out).toContain(`MIRUNE_RING_ROOT：${m.hdd}/mirune/ring → ${m.hdd}/other/ring`);
    expect(envValue(m, 'MIRUNE_RING_ROOT')).toBe(`${m.hdd}/other/ring`);
    expect(r.out).toContain('コンテナは再起動していません');
  });

  it('既存の .envにあるほかの項目を残し、質問に出ない置き場は勧めた場所に変えない（手動で作成した環境を移す）', () => {
    // 手で作った環境の形：状態ディレクトリなし、COMPOSE_FILEなし、ARCHIVE_ROOTなし（既定の場所に置いてある）
    rmSync(join(m.deploy, '.install-state'), { recursive: true });
    rmSync(join(m.deploy, 'compose.local.yml'));
    writeFileSync(
      join(m.deploy, '.env'),
      [
        '# 手動で作成した環境',
        'POSTGRES_PASSWORD=ExistingSecret0123456789abcdefgh',
        `MIRUNE_DATA_DIR=${m.data}`,
        `MIRUNE_RING_ROOT=${m.hdd}/mirune/ring`,
        `MIRUNE_BACKUP_ROOT=${m.hdd}/mirune/backup`,
        'MIRUNE_CONVERT_MODE=batch',
        'COMPOSE_PROFILES=managed-b',
        'MIRAKC_B_URL=http://mirakc-b:40773',
        'MIRUNE_UID=1000',
        'MIRUNE_GID=1000',
        '',
      ].join('\n'),
    );
    m.put('calls.log', '');
    // インストール済みの環境では、置き場の答えを渡さない（いまの .envが既定）
    const r = m.run(['--yes']);
    expect(r.status).toBe(0);
    expect(envValue(m, 'POSTGRES_PASSWORD')).toBe('ExistingSecret0123456789abcdefgh');
    expect(envValue(m, 'MIRUNE_CONVERT_MODE')).toBe('batch');
    expect(envValue(m, 'COMPOSE_FILE')).toBe('compose.yml:compose.local.yml:compose.nvidia.yml');
    expect(envValue(m, 'MIRUNE_WORKER_FLAVOR')).toBe('nvidia');
    // ARCHIVE_ROOTなどは書かれていなかったので、書き足さない（勧めた場所に変えると、データの場所が変わる）
    expect(envOf(m)).not.toMatch(/^MIRUNE_ARCHIVE_ROOT=/m);
    expect(r.out).not.toContain('ExistingSecret');
    expect(existsSync(join(m.deploy, '.install-state', 'answers.env'))).toBe(true);
    // 書き換える前の .envを1世代だけ残す（戻せるように）。所有者のみ読み書きできる
    const backup = join(m.deploy, '.install-state', 'env.backup');
    expect(readFileSync(backup, 'utf8')).toContain('MIRUNE_CONVERT_MODE=batch');
    expect(readFileSync(backup, 'utf8')).not.toContain('COMPOSE_FILE');
    expect(statSync(backup).mode & 0o777).toBe(0o600);
    expect(m.called(/docker compose (build|up|run)/)).toBe(false);
    expect(m.called(/^sudo install/)).toBe(false);
  });

  it('全録の定義が変更されるかは、現在の重ねと新しい重ねのconfig-hash（recordingを有効にして）で判定する', () => {
    // compose.local.ymlの中身が変わっても、config-hashが同じなら「変わりません」
    writeFileSync(join(m.dev, 'dev', 'px4video0'), '');
    m.put('major-px4video0', 'f4\n');
    m.put('calls.log', '');
    let r = m.run(['--dry-run', ...sets(m)]);
    expect(r.out).toContain('compose.local.ymlの変更');
    expect(r.out).toContain('全録（mirakc-a）の定義は変更されません');
    expect(r.out).not.toContain('全録（mirakc-a）の定義が変更されます');
    expect(m.called(/--profile recording .*config --hash mirakc-a$/)).toBe(true);
    // 違うときは変わります。出せなければ判定できないと言う
    m.put('hash-new', 'hashB\n');
    r = m.run(['--dry-run', ...sets(m)]);
    expect(r.out).toContain('全録（mirakc-a）の定義が変更されます');
    m.put('hash-new', '');
    r = m.run(['--dry-run', ...sets(m)]);
    expect(r.out).toContain('全録（mirakc-a）の定義が変更されるかを判定できませんでした');
    expect(r.out).not.toContain('全録（mirakc-a）の定義が変更されます');
  });
});

describe('インストール済みの環境のGPU（.envが古い）', () => {
  // 手で作った環境の形：.envには古いMIRUNE_WORKER_FLAVOR=cpuが残り、実際は手でCOMPOSE_FILEを渡してnvidiaの重ねで動作している
  function handBuiltLike(opts: Parameters<typeof standard>[0] = {}) {
    m = standard(opts);
    writeFileSync(
      join(m.deploy, '.env'),
      [
        'POSTGRES_PASSWORD=ExistingSecret0123456789abcdefgh',
        `MIRUNE_DATA_DIR=${m.data}`,
        `MIRUNE_RING_ROOT=${m.hdd}/mirune/ring`,
        `MIRUNE_BACKUP_ROOT=${m.hdd}/mirune/backup`,
        'MIRUNE_WORKER_FLAVOR=cpu',
        'COMPOSE_PROFILES=managed-b',
        'MIRAKC_B_URL=http://mirakc-b:40773',
        'MIRUNE_UID=1000',
        'MIRUNE_GID=1000',
        '',
      ].join('\n'),
    );
    m.put('mirune-containers', 'abc123\n');
    m.put('worker-container', 'w123\n');
    m.put('worker-image', 'mirune-worker:nvidia\n');
    m.put(
      'config-files',
      `${m.deploy}/compose.yml,${m.deploy}/compose.hand.yml,${m.deploy}/compose.nvidia.yml\n`,
    );
    m.put('own-ports', '127.0.0.1:3000->3000/tcp\n');
    m.put('ss.out', 'LISTEN 0 4096 127.0.0.1:3000 0.0.0.0:* users:(("docker-proxy",pid=9,fd=4))\n');
  }

  it('動作しているnvidiaの形を採り、食い違いを表示して、.envの値を修正する差分に出す（黙ってcpuにしない）', () => {
    handBuiltLike();
    const r = m.run(['--dry-run', '--yes']);
    expect(r.status).toBe(0);
    expect(r.out).toContain(
      '注意：変換の仕組みはnvidiaの形で動作しています（根拠：動作している変換の仕組みのイメージ）',
    );
    expect(r.out).toContain('.envのMIRUNE_WORKER_FLAVOR（cpu）と食い違っている');
    expect(r.out).toContain('変換に使用するGPU        nvidia');
    expect(r.out).not.toContain('GPUを使用しない設定です');
    expect(r.out).toContain('MIRUNE_WORKER_FLAVOR：cpu → nvidia');
    expect(r.out).toContain(
      'COMPOSE_FILE：（なし） → compose.yml:compose.local.yml:compose.nvidia.yml',
    );
    // 同じ中身なら全録の定義は変わらない
    expect(r.out).toContain('全録（mirakc-a）の定義は変更されません');
    expect(r.out).not.toContain('全録（mirakc-a）の定義が変更されます');
    // --dry-runは何も書かない
    expect(envValue(m, 'MIRUNE_WORKER_FLAVOR')).toBe('cpu');
  });

  it('書くときは .envの変種もnvidiaに修正する。コンテナは起動し直さない', () => {
    handBuiltLike();
    m.put('calls.log', '');
    const r = m.run(['--yes']);
    expect(r.status).toBe(0);
    expect(envValue(m, 'MIRUNE_WORKER_FLAVOR')).toBe('nvidia');
    expect(envValue(m, 'COMPOSE_FILE')).toBe('compose.yml:compose.local.yml:compose.nvidia.yml');
    expect(m.called(/docker compose (build|up|run)/)).toBe(false);
  });

  it('workerのコンテナがなくても、動作しているコンテナのcomposeファイルの重ねから分かる', () => {
    handBuiltLike();
    m.rm('worker-container');
    m.rm('worker-image');
    const r = m.run(['--dry-run', '--yes']);
    expect(r.out).toContain('根拠：動作しているコンテナのcomposeファイルの重ね');
    expect(r.out).toContain('変換に使用するGPU        nvidia');
  });

  it('環境変数COMPOSE_FILEで重ねているときも、それを採る', () => {
    handBuiltLike();
    m.rm('mirune-containers');
    m.rm('worker-container');
    m.rm('worker-image');
    m.rm('config-files');
    const r = m.run(['--dry-run', '--yes'], '', {
      COMPOSE_FILE: 'compose.yml:compose.hand.yml:compose.nvidia.yml',
    });
    expect(r.out).toContain('根拠：環境変数COMPOSE_FILEの重ね');
    expect(r.out).toContain('変換に使用するGPU        nvidia');
  });

  it('--set GPU= の指定は、動作している形より優先する', () => {
    handBuiltLike();
    const r = m.run(['--dry-run', '--yes', '--set', 'GPU=none']);
    expect(r.out).toContain('変換に使用するGPU        none');
  });

  it('動作しているのがnvidiaなのにGPUを検出できないときは、停止せずに警告する', () => {
    handBuiltLike({ nvidia: false });
    const r = m.run(['--dry-run', '--yes']);
    expect(r.status).toBe(2);
    expect(r.out).toContain('NVIDIAのGPUが検出できません。動作している構成がnvidiaのため');
    expect(r.out).toContain('変換に使用するGPU        nvidia');
  });

  it('動作しているのがcpuの形なら、GPUがあってもcpuを採り、変換が動作しない警告を出す', () => {
    handBuiltLike();
    m.put('worker-image', 'mirune-worker:cpu\n');
    m.put('config-files', `${m.deploy}/compose.yml,${m.deploy}/compose.hand.yml\n`);
    const r = m.run(['--dry-run', '--yes']);
    expect(r.out).toContain('変換に使用するGPU        none');
    expect(r.out).toContain('GPUを使用しない設定です');
  });
});

describe('--dry-run', () => {
  it('ファイルもディレクトリも作らず、sudoを呼ばず、何を行うかを表示する', () => {
    m = standard();
    const before = listTree(m.root);
    const r = m.run(['--yes', '--dry-run', ...standardSets(m)]);
    expect(r.status).toBe(0);
    expect(r.out).toContain('--dry-runのため、何も変更しません');
    expect(r.out).toContain('POSTGRES_PASSWORD：作成します（値は表示しません）');
    expect(r.out).toContain(
      'COMPOSE_FILE：（なし） → compose.yml:compose.local.yml:compose.nvidia.yml',
    );
    expect(r.out).toContain('sudo tailscale serve --bg --https=443');
    expect(listTree(m.root).filter((p) => !p.startsWith(m.fake))).toEqual(
      before.filter((p) => !p.startsWith(m.fake)),
    );
    expect(m.called(/^sudo |docker compose (build|up|run)|^install /)).toBe(false);
  });
});

describe('--regenerate-compose', () => {
  beforeEach(() => {
    m = standard();
    expect(m.run(['--yes', ...standardSets(m)]).status).toBe(0);
  });

  it('デバイスが変わっていなければ何も変えない', () => {
    const r = m.run(['--regenerate-compose', '--yes']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('現在の検出の結果と同じです');
  });

  it('デバイスが変わっていれば差分を見せて書き直し、起動はしない', () => {
    rmSync(join(m.dev, 'dev', 'dvb'), { recursive: true });
    m.put('calls.log', '');
    const r = m.run(['--regenerate-compose', '--yes']);
    // 前回の答えは「このマシンのチューナーを使う」なので、見つからないことを警告する
    expect(r.status).toBe(2);
    expect(r.out).toContain('チューナーのデバイスが見つかりません');
    expect(r.out).toContain('-      - /dev/dvb:/dev/dvb');
    expect(r.out).toContain('反映のために ./update/update.sh を実行してください');
    expect(readFileSync(join(m.deploy, 'compose.local.yml'), 'utf8')).not.toContain('/dev/dvb');
    expect(m.called(/docker compose (build|up|run)/)).toBe(false);
  });

  it('--dry-runなら書かない', () => {
    rmSync(join(m.dev, 'dev', 'dvb'), { recursive: true });
    const r = m.run(['--regenerate-compose', '--dry-run']);
    expect(r.out).toContain('--dry-runのため、作成しません');
    expect(readFileSync(join(m.deploy, 'compose.local.yml'), 'utf8')).toContain('/dev/dvb');
  });
});

describe('--footprint', () => {
  it('作成したものの一覧を出し、何も削除しない', () => {
    m = standard();
    m.run(['--yes', ...standardSets(m)]);
    m.put('calls.log', '');
    const r = m.run(['--footprint']);
    expect(r.status).toBe(0);
    expect(r.out).toContain(join(m.deploy, '.env'));
    expect(r.out).toContain(join(m.deploy, 'compose.local.yml'));
    expect(r.out).toContain(`${m.hdd}/mirune/ring`);
    expect(r.out).toContain(`${m.hdd}/mirune/archive`);
    // 設定と作業データとデータベースが同じ置き場でも、1回だけ出す
    expect(r.out.split('\n').filter((l) => l === `  ${m.data}`)).toHaveLength(1);
    expect(r.out).toContain('システム側のファイル');
    expect(r.out).toContain('/etc/systemd/system/mirune-storage-watch.timer');
    expect(r.out).toContain(`${m.hdd}/mirune/ring/.mirune-storage（置き場所の目印）`);
    expect(r.out).toContain('アンインストールしても残ります');
    expect(r.out).toContain('削除の手順は手順書');
    // 読むだけの docker compose config --images は呼ぶ。作る・消す呼び出しはしない
    expect(m.calls().join('\n')).not.toMatch(/\brm\b|docker compose (?!.*config)|\bdown\b/);
  });
});

describe('--footprintのコンテナとイメージ', () => {
  it('Dockerの--formatが字下げを削っても、字下げを付けて出す。postgresとredisも載せる（ほかが使用するものは載せない）', () => {
    m = standard({ tailscale: false });
    expect(m.run(['--yes', ...standardSets(m)]).status).toBe(0);
    // 作り物のdockerは、--formatの先頭の空白を付けずに返す（Docker 29.9と同じ）
    m.put('mirune-names', 'mirune-web-1\nmirune-worker-1\n');
    m.put('images', 'mirune-web:dev\npostgres:16\nredis:7\nubuntu:24.04\n');
    m.put('compose-images', 'mirune-web:dev\npostgres:16\nredis:7\n');
    m.put('others-images', 'redis:7|other\n');
    const r = m.run(['--footprint']);
    const lines = r.out.split('\n');
    expect(lines).toContain('  mirune-web-1');
    expect(lines).toContain('  mirune-worker-1');
    expect(lines).toContain('  mirune-web:dev');
    expect(lines).toContain('  postgres:16');
    expect(lines).not.toContain('  redis:7');
    expect(lines).not.toContain('  ubuntu:24.04');
    // 欄の区切りの空行は、1行にする（Tailscaleがなくても、2行続けない）
    expect(r.out).not.toContain('\n\n\n');
  });
});

describe('--footprintのシステム側のファイル', () => {
  it('Dockerの導入で書いた鍵（docker.asc）と、NVIDIAの鍵も載せる', () => {
    m = standard();
    expect(m.run(['--yes', ...standardSets(m)]).status).toBe(0);
    const fsroot = m.fsroot;
    mkdirSync(join(fsroot, 'etc', 'apt', 'keyrings'), { recursive: true });
    writeFileSync(join(fsroot, 'etc', 'apt', 'keyrings', 'docker.asc'), 'k');
    mkdirSync(join(fsroot, 'usr', 'share', 'keyrings'), { recursive: true });
    writeFileSync(
      join(fsroot, 'usr', 'share', 'keyrings', 'nvidia-container-toolkit-keyring.gpg'),
      'k',
    );
    const r = m.run(['--footprint']);
    expect(r.out).toContain('/etc/apt/keyrings/docker.asc');
    expect(r.out).toContain('/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg');
  });
});

describe('インストール済みの環境で、Dockerの保存場所の空きが20 GB未満のとき', () => {
  const low = (mm: Machine) => {
    mm.put('mounts', `/ 1 10000000\n${mm.hdd} 2 2900000000\n`);
  };

  beforeEach(() => {
    m = standard();
    expect(m.run(['--yes', ...standardSets(m)]).status).toBe(0);
    low(m);
  });

  it('buildしない--regenerate-composeと--reconfigureは、停止せずに警告し、整理する方法を案内する', () => {
    let r = m.run(['--regenerate-compose', '--yes']);
    expect(r.status).not.toBe(1);
    expect(r.out).toContain('Dockerの保存場所');
    expect(r.out).toContain('20 GB以上が必要です。この操作はbuildしないため進めます');
    expect(r.out).toContain('./update/update.sh');
    expect(r.out).not.toContain('対応が必要');

    r = m.run(['--reconfigure', '--yes', ...standardSets(m)]);
    expect(r.status).not.toBe(1);
    expect(r.out).toContain('Dockerの保存場所');
  });

  it('それ以外（--checkなど）は停止し、更新コマンドと手動で打つコマンドを案内する', () => {
    const r = m.run(['--check']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('Dockerの保存場所');
    expect(r.out).toContain('./update/update.shを実行してください');
    expect(r.out).toContain('docker image prune -a -f --filter until=12h');
    expect(r.out).toContain('docker builder prune -f --filter until=24h');
    expect(r.out).toContain('Mirune以外で使用していないイメージも削除されます');
  });
});
