import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  body,
  envOf,
  envValue,
  makeMachine,
  repoRoot,
  standard,
  standardSets,
  testShell,
  type Machine,
} from './harness';

/*
 * インストーラー（install.sh）の流れ：新しいマシンへのインストール、実行場所、デバイス、GPU、置き場。
 * 本物のdockerやデバイスは使わず、PATHを作り物の置き場だけにして確かめる（作り物はharness.ts）。
 * 実際のdocker composeに通す試験はcompose.test.ts。
 */

let m: Machine;

/**
 * nvidiaの機械（harnessが /dev/nvidia* を置く）で、compose.local.ymlの最後に付く、workerへのGPUのデバイスの明記。
 * 明記しないと、daemon-reloadで動作中のworkerだけがGPUを見失う（docs/design/skeleton.md §2.2.1）
 */
/**
 * Linux（WSL2でない）では、カードリーダーの答えが「使わない」でも、全録のコンテナにUSBのデバイスを渡す
 * （渡すかどうかを変えると全録の再作成が要るため。docs/design/tuner-pc-decode.md §5.3）
 */
const USB_A = [
  '  mirakc-a:',
  '    volumes:',
  '      - /dev/bus/usb:/dev/bus/usb',
  '    device_cgroup_rules:',
  "      - 'c 189:* rmw'",
].join('\n');
const NVIDIA_WORKER = [
  '  worker:',
  '    devices:',
  '      - /dev/nvidia0:/dev/nvidia0',
  '      - /dev/nvidiactl:/dev/nvidiactl',
  '      - /dev/nvidia-uvm:/dev/nvidia-uvm',
  '      - /dev/nvidia-uvm-tools:/dev/nvidia-uvm-tools',
  '      - /dev/nvidia-modeset:/dev/nvidia-modeset',
].join('\n');

afterEach(() => {
  m.cleanup();
});

describe('新しいマシン（PT3 + カードリーダー + NVIDIA）', () => {
  beforeEach(() => {
    m = standard();
  });

  it('設定を生成し、順にbuild・起動して、終了コード0で終わる', () => {
    const r = m.run(['--yes', ...standardSets(m)]);
    // LANのアドレスと、tailscale serveのHTTPSの両方を案内する
    expect(r.out).toContain('http://192.0.2.10:8730/ を開くと、初期設定が始まります');
    expect(r.out).toContain('https://machine.example.ts.net/ でアクセスできます');
    expect(r.out).toContain('ログインはありません');
    expect(r.status).toBe(0);

    // compose.local.ymlは、手書きのPT3＋カードリーダーの重ね（黄金ファイル）に、workerのGPUのデバイスを足した中身
    // （注釈と空行を除く）。mirakc-a・mirakc-bの部分は黄金ファイルと同じ
    const local = readFileSync(join(m.deploy, 'compose.local.yml'), 'utf8');
    const golden = readFileSync(
      join(repoRoot, 'deploy', 'install', 'testdata', 'compose.pt3-cardreader.yml'),
      'utf8',
    );
    expect(body(local)).toBe(`${body(golden)}\n${NVIDIA_WORKER}`);

    expect(envValue(m, 'COMPOSE_FILE')).toBe('compose.yml:compose.local.yml:compose.nvidia.yml');
    expect(envValue(m, 'MIRUNE_WORKER_FLAVOR')).toBe('nvidia');
    expect(envValue(m, 'COMPOSE_PROFILES')).toBe('managed-b');
    expect(envValue(m, 'MIRAKC_B_URL')).toBe('http://mirakc-b:40773');
    expect(envValue(m, 'POSTGRES_PASSWORD')).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(envValue(m, 'MIRUNE_BACKUP_ROOT')).toBe(`${m.hdd}/mirune/backup`);
    expect(envValue(m, 'MIRUNE_UID')).toBe('1000');
    // バージョン、イメージの取得元、開発用の利用者は書かない。recordingは絶対に入れない
    expect(envOf(m)).not.toMatch(/MIRUNE_VERSION|MIRUNE_IMAGE_PREFIX|MIRUNE_DEV_USER/);
    expect(envOf(m)).not.toMatch(/^COMPOSE_PROFILES=.*recording/m);
    // 既定と同じ値は注釈のまま書かない（画面の待ち受け0.0.0.0:8730も既定）
    expect(envOf(m)).not.toMatch(/^MIRUNE_DB_DIR=|^MIRUNE_WORK_ROOT=|^MIRUNE_HLS_ROOT=/m);
    expect(envOf(m)).not.toMatch(/^MIRUNE_HTTP_ADDRESS=|^MIRUNE_HTTP_PORT=|MIRUNE_WEB_PORT/m);
    expect(statSync(join(m.deploy, '.env')).mode & 0o777).toBe(0o600);
    expect(statSync(join(m.deploy, '.install-state')).mode & 0o777).toBe(0o700);

    expect(readFileSync(join(m.deploy, '.install-state', 'version'), 'utf8')).toBe('9.8.7-dev\n');
    expect(readFileSync(join(m.deploy, '.install-state', 'devices.txt'), 'utf8')).toBe(
      'dvb=yes\ncard-reader=yes\n' +
        'nvidia-node /dev/nvidia0\nnvidia-node /dev/nvidiactl\nnvidia-node /dev/nvidia-uvm\n' +
        'nvidia-node /dev/nvidia-uvm-tools\nnvidia-node /dev/nvidia-modeset\n',
    );
    // 更新コマンドの基準
    expect(existsSync(join(m.deploy, '.update-state', 'mirakc-a.image-fp'))).toBe(true);
    expect(existsSync(join(m.deploy, '.update-state', 'mirakc-a.files-hash'))).toBe(true);
  });

  it('build → build mirakc-a → postgres redis → db-migrate → web worker → mirakc-b → mirakc-aの順で呼ぶ', () => {
    m.run(['--yes', ...standardSets(m)]);
    const log = m.calls();
    const idx = (re: RegExp) => log.findIndex((l) => re.test(l));
    const order = [
      /^docker compose build$/,
      /^docker compose --profile \* build mirakc-a$/,
      /^docker compose up -d --wait --no-deps postgres redis$/,
      /^docker compose run --rm --no-deps db-migrate$/,
      /^docker compose up -d --wait --wait-timeout 300 --no-deps web worker$/,
      /^docker compose up -d --no-deps mirakc-b$/,
      /^docker compose --profile \* up -d --no-deps mirakc-a$/,
    ].map(idx);
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // 全録と予約・視聴は設定がない間unhealthyなので、--waitを付けない。引数なしのupもない
    expect(log.filter((l) => l.includes(' up ') && !l.includes('--no-deps'))).toEqual([]);
    expect(log.some((l) => /mirakc-[ab]/.test(l) && l.includes('--wait'))).toBe(false);
  });

  it('インストールのコマンドに、削除に当たる操作（down、-v、rm）がない', () => {
    m.run(['--yes', ...standardSets(m)]);
    const log = m.calls().join('\n');
    expect(log).not.toMatch(/docker compose .*\bdown\b/);
    expect(log).not.toMatch(/ -v\b|--volumes|\brm -rf|docker rm|docker volume|docker system prune/);
    expect(log).not.toMatch(/^sudo rm|^rm /m);
  });

  it('ディレクトリはsudo install -dで作り、tailscale serveをsudoで設定する', () => {
    m.run(['--yes', ...standardSets(m)]);
    for (const d of [
      m.data,
      `${m.data}/mirakc-a`,
      `${m.data}/mirakc-b`,
      `${m.data}/logs`,
      `${m.data}/work`,
      `${m.data}/hls`,
      `${m.hdd}/mirune/ring`,
      `${m.hdd}/mirune/archive`,
      `${m.hdd}/mirune/backup`,
    ]) {
      expect(m.called(new RegExp(`^sudo install -d -o 1000 -g 1000 -m 0755 ${d}$`))).toBe(true);
      expect(existsSync(d)).toBe(true);
    }
    expect(m.called(/^sudo tailscale serve --bg --https=443 http:\/\/127\.0\.0\.1:8730$/)).toBe(
      true,
    );
  });

  it('GPUの動作確認（小さなイメージの取得）を確認なしに実行するのは、既定のyesのとき', () => {
    m.run(['--yes', ...standardSets(m)]);
    expect(m.called(/^docker run --rm --gpus all ubuntu:24\.04 nvidia-smi -L$/)).toBe(true);
  });

  it('GPU_SMOKE_TEST=noなら動作確認のイメージを取りに行かない', () => {
    const r = m.run(['--yes', ...standardSets(m, { GPU_SMOKE_TEST: 'no' })]);
    expect(r.status).toBe(0);
    expect(m.called(/^docker run /)).toBe(false);
  });

  it('GPUの動作確認が通らなければ、buildの前に停止する', () => {
    m.put('fail-gpu-smoke', '');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('コンテナからGPUを認識できません');
    expect(m.called(/docker compose build/)).toBe(false);
    expect(existsSync(join(m.deploy, '.env'))).toBe(false);
  });

  it('秘密の値（データベースのパスワード）が、画面にもinstall.logにも出ない', () => {
    const r = m.run(['--yes', ...standardSets(m)]);
    const secret = envValue(m, 'POSTGRES_PASSWORD') ?? '';
    expect(secret).toHaveLength(32);
    expect(r.out).not.toContain(secret);
    expect(readFileSync(join(m.deploy, '.install-state', 'install.log'), 'utf8')).not.toContain(
      secret,
    );
    expect(readFileSync(join(m.deploy, '.install-state', 'answers.env'), 'utf8')).not.toContain(
      secret,
    );
    expect(readFileSync(join(m.deploy, '.install-state', 'answers.env'), 'utf8')).not.toContain(
      'PASSWORD',
    );
    expect(m.calls().join('\n')).not.toContain(secret);
  });

  it('実行の記録（install.log）に、実行の経過が残る', () => {
    m.run(['--yes', ...standardSets(m)]);
    const log = readFileSync(join(m.deploy, '.install-state', 'install.log'), 'utf8');
    expect(log).toContain('== 前提の確認');
    expect(log).toContain('== 起動');
  });
});

describe('実行場所と実行ユーザー', () => {
  beforeEach(() => {
    m = standard();
  });

  it('リポジトリの外に置いたインストーラーは、何も呼ばずに停止する', () => {
    const outside = join(m.root, 'elsewhere', 'install');
    mkdirSync(outside, { recursive: true });
    const lib = readFileSync(join(m.deploy, 'install', 'lib.sh'));
    const sh = readFileSync(join(m.deploy, 'install', 'install.sh'));
    writeFileSync(join(outside, 'lib.sh'), lib);
    writeFileSync(join(outside, 'install.sh'), sh);
    const r = spawnSync('/bin/sh', [join(outside, 'install.sh'), '--yes'], {
      encoding: 'utf8',
      env: { PATH: m.bin, FAKE: m.fake },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('リポジトリの中から実行されていません');
    expect(r.stderr).toContain('git clone');
    expect(m.calls().join('')).toBe('');
  });

  it('rootのまま（sudoを経由せず）実行されたら停止する', () => {
    m.put('uid', '0\n');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('rootのまま実行されています');
    expect(m.called(/docker compose/)).toBe(false);
  });

  it('知らない質問の鍵を --setで渡したら停止する', () => {
    const r = m.run(['--set', 'NOPE=1', '--yes']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('知らない質問の鍵です：NOPE');
  });
});

describe('チューナーとカードリーダーの検出', () => {
  it('動的な番号のチューナー（px4_drv）は、ノードごとにdevices: で渡し、メジャー番号の規則を追加する', () => {
    m = makeMachine({ nvidia: true, tailscale: true, lsusb: true, git: true });
    mkdirSync(join(m.dev, 'dev', 'bus', 'usb'), { recursive: true });
    for (let i = 0; i < 8; i++) {
      writeFileSync(join(m.dev, 'dev', `pxmlt8video${i}`), '');
      m.put(`major-pxmlt8video${i}`, 'f4\n'); // 16進の0xf4 = 244
    }
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.out).toContain('USBのチューナーは、抜き差しでデバイスが削除されます');
    expect(r.status).toBe(2);
    const local = readFileSync(join(m.deploy, 'compose.local.yml'), 'utf8');
    const devices = local.split('\n').filter((l) => l.includes('/dev/pxmlt8video'));
    // mirakc-aとmirakc-bに8本ずつ
    expect(devices).toHaveLength(16);
    expect(local).toContain('      - /dev/pxmlt8video0:/dev/pxmlt8video0\n');
    expect(local).toContain("      - 'c 244:* rmw'\n");
    expect(local).not.toContain('/dev/dvb');
    expect(readFileSync(join(m.deploy, '.install-state', 'devices.txt'), 'utf8')).toContain(
      'node /dev/pxmlt8video0 244\n',
    );
    // カードリーダーはmirakc-aのみ
    const parts = local.split('  mirakc-b:');
    expect(parts[0]).toContain('/dev/bus/usb:/dev/bus/usb');
    expect(parts[1]).not.toContain('/dev/bus/usb');
  });

  it('チューナーもカードリーダーもないマシンでは、空のservicesを生成し、チューナーのあるマシンを案内する', () => {
    m = makeMachine({ nvidia: true, tailscale: true, git: true });
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    expect(r.out).toContain(
      'チューナーのあるマシン（Mirakurunまたはmirakc）は、初期設定で登録します',
    );
    // チューナーはなく、全録にはUSBのデバイス（全録の再作成を避けるため常に渡す）、workerにはGPUのデバイスを渡す
    expect(body(readFileSync(join(m.deploy, 'compose.local.yml'), 'utf8'))).toBe(
      `services:\n${USB_A}\n${NVIDIA_WORKER}`,
    );
    expect(envValue(m, 'COMPOSE_FILE')).toBe('compose.yml:compose.local.yml:compose.nvidia.yml');
  });

  it('カードリーダーのみ（復号をこのマシンで行う）なら、mirakc-aにのみUSBを渡す', () => {
    m = makeMachine({ nvidia: true, tailscale: true, lsusb: true, git: true });
    mkdirSync(join(m.dev, 'dev', 'bus', 'usb'), { recursive: true });
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    const local = readFileSync(join(m.deploy, 'compose.local.yml'), 'utf8');
    expect(body(local)).toBe(
      [
        'services:',
        '  mirakc-a:',
        '    volumes:',
        '      - /dev/bus/usb:/dev/bus/usb',
        '    device_cgroup_rules:',
        "      - 'c 189:* rmw'",
        NVIDIA_WORKER,
      ].join('\n'),
    );
  });

  describe('カードリーダーの見分け（説明の言葉や機種のIDに頼らない）', () => {
    const detects = (): string =>
      readFileSync(join(m.deploy, '.install-state', 'devices.txt'), 'utf8')
        .split('\n')
        .find((l) => l.startsWith('card-reader=')) ?? '';

    /** USBのインターフェース（/sys/bus/usb/devices/<名前>/bInterfaceClass） */
    const usbInterface = (name: string, cls: string): void => {
      const dir = join(m.sys, 'sys', 'bus', 'usb', 'devices', name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'bInterfaceClass'), `${cls}\n`);
    };
    const machine = (opts: { lsusb: boolean }): void => {
      m = makeMachine({ nvidia: true, tailscale: true, lsusb: opts.lsusb, git: true });
      mkdirSync(join(m.dev, 'dev', 'bus', 'usb'), { recursive: true });
    };

    it('Realtekの複合デバイス（0bda:0169、説明はMass Storage Device）を、インターフェースのクラス0x0bで見つける', () => {
      machine({ lsusb: true });
      m.put(
        'lsusb.out',
        'Bus 001 Device 002: ID 0bda:0169 Realtek Semiconductor Corp. Mass Storage Device\n',
      );
      // 同じデバイスの2つのインターフェース：Chip/SmartCard（0b）とMass Storage（08）
      usbInterface('1-4:1.0', '0b');
      usbInterface('1-4:1.1', '08');
      const r = m.run(['--yes', ...standardSets(m)]);
      expect(r.status).toBe(0);
      expect(r.out).toContain('カードリーダー：USBのカードリーダーがあります');
      expect(detects()).toBe('card-reader=yes');
    });

    it('lsusbがなくても、/sys のクラスで見つける', () => {
      machine({ lsusb: false });
      usbInterface('1-4:1.0', '0b');
      m.run(['--yes', ...standardSets(m)]);
      expect(detects()).toBe('card-reader=yes');
    });

    it('/sys が読めないとき（コンテナなど）は、lsusb -vのChip/SmartCardのクラスで見つける', () => {
      machine({ lsusb: true });
      m.put(
        'lsusb.out',
        'Bus 001 Device 002: ID 0bda:0169 Realtek Semiconductor Corp. Mass Storage Device\n',
      );
      m.put(
        'lsusb-v.out',
        [
          'Bus 001 Device 002: ID 0bda:0169 Realtek Semiconductor Corp. Mass Storage Device',
          '      bInterfaceClass        11 ',
          '      bInterfaceClass         8 Mass Storage',
          '',
        ].join('\n'),
      );
      m.run(['--yes', ...standardSets(m)]);
      expect(detects()).toBe('card-reader=yes');
    });

    it('SDカードのリーダーのみ（Mass Storageのクラスのみ）は、カードリーダーとみなさない', () => {
      machine({ lsusb: true });
      m.put(
        'lsusb.out',
        'Bus 001 Device 002: ID 0bda:0316 Realtek Semiconductor Corp. Mass Storage Device\n',
      );
      usbInterface('1-4:1.0', '08');
      m.run(['--yes', ...standardSets(m)]);
      expect(detects()).toBe('card-reader=no');
    });

    it('説明の言葉や機種のIDでも見つける（クラスが読めない環境）', () => {
      machine({ lsusb: true });
      m.put('lsusb.out', 'Bus 001 Device 003: ID 04e6:5810 Identive Technologies SCR3310\n');
      m.run(['--yes', ...standardSets(m)]);
      expect(detects()).toBe('card-reader=yes');
    });

    it('/dev/bus/usb がなければ（USBを渡せない）、クラスが0bでも見つけたことにしない', () => {
      m = makeMachine({ nvidia: true, tailscale: true, lsusb: true, git: true });
      usbInterface('1-4:1.0', '0b');
      m.run(['--yes', ...standardSets(m)]);
      expect(detects()).toBe('card-reader=no');
    });
  });

  it('LOCAL_TUNERS=noなら、チューナーのデバイスがあっても渡さない（GPUのデバイスは渡す）', () => {
    m = standard();
    m.run(['--yes', ...standardSets(m, { LOCAL_TUNERS: 'no', CARD_READER: 'no' })]);
    expect(body(readFileSync(join(m.deploy, 'compose.local.yml'), 'utf8'))).toBe(
      `services:\n${USB_A}\n${NVIDIA_WORKER}`,
    );
  });
});

describe('GPUのデバイスの明記（daemon-reloadでGPUを見失わないための、workerのdevices:）', () => {
  const local = (): string => readFileSync(join(m.deploy, 'compose.local.yml'), 'utf8');
  const devicesTxt = (): string =>
    readFileSync(join(m.deploy, '.install-state', 'devices.txt'), 'utf8');

  it('いま存在する /dev/nvidia* のみを、workerに渡す（mirakc-aには渡さない）', () => {
    m = makeMachine({ nvidia: true, tailscale: true, git: true });
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    const parts = local().split('  worker:');
    expect(parts).toHaveLength(2);
    expect(parts[0]).not.toContain('nvidia');
    for (const node of [
      'nvidia0',
      'nvidiactl',
      'nvidia-uvm',
      'nvidia-uvm-tools',
      'nvidia-modeset',
    ]) {
      expect(parts[1]).toContain(`      - /dev/${node}:/dev/${node}\n`);
    }
    // 検出の結果の控えにも残す（変わったら再実行で差分を見せる）
    expect(devicesTxt()).toContain('nvidia-node /dev/nvidia0\n');
    expect(devicesTxt()).toContain('nvidia-node /dev/nvidiactl\n');
  });

  it('GPUが2枚なら /dev/nvidia0 と /dev/nvidia1 を、MIGの /dev/nvidia-caps は渡さない', () => {
    m = makeMachine({ nvidia: true, tailscale: true, git: true });
    writeFileSync(join(m.dev, 'dev', 'nvidia1'), '');
    mkdirSync(join(m.dev, 'dev', 'nvidia-caps'), { recursive: true });
    writeFileSync(join(m.dev, 'dev', 'nvidia-caps', 'nvidia-cap1'), '');
    m.run(['--yes', ...standardSets(m)]);
    expect(local()).toContain(
      '      - /dev/nvidia0:/dev/nvidia0\n      - /dev/nvidia1:/dev/nvidia1\n',
    );
    expect(local()).not.toContain('nvidia-caps');
  });

  it('存在しないデバイスは書かない（書くとコンテナが起動できない）', () => {
    m = makeMachine({ nvidia: true, tailscale: true, git: true });
    rmSync(join(m.dev, 'dev', 'nvidia-modeset'));
    m.run(['--yes', ...standardSets(m)]);
    expect(local()).not.toContain('nvidia-modeset');
    expect(local()).toContain('/dev/nvidia-uvm:/dev/nvidia-uvm\n');
  });

  it('/dev/nvidia-uvmがなければ、警告して案内する（作成されるまでは明記されない）', () => {
    m = makeMachine({ nvidia: true, tailscale: true, git: true });
    rmSync(join(m.dev, 'dev', 'nvidia-uvm'));
    rmSync(join(m.dev, 'dev', 'nvidia-uvm-tools'));
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(2);
    expect(r.out).toContain('/dev/nvidia-uvmがありません');
    expect(r.out).toContain('nvidia-modprobe -u -c=0');
    expect(local()).not.toContain('nvidia-uvm');
  });

  it('/dev/nvidia* が1つもなければ、警告して、devices: は書かない', () => {
    m = makeMachine({ nvidia: true, nvidiaNodes: false, tailscale: true, git: true });
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(2);
    expect(r.out).toContain('GPUのデバイス（/dev/nvidia*）が見つかりません');
    expect(body(local())).toBe(`services:\n${USB_A}`);
    expect(devicesTxt()).not.toContain('nvidia-node');
  });

  it('GPUを使用しない指定（GPU=none）なら、/dev/nvidia* があっても書かない', () => {
    m = makeMachine({ nvidia: true, tailscale: true, git: true });
    m.run(['--yes', ...standardSets(m, { GPU: 'none' })]);
    expect(local()).not.toContain('nvidia');
    expect(body(local())).toBe(`services:\n${USB_A}`);
  });

  it('Windows（WSL2）では /dev/nvidia* を探さない（GPUは /dev/dxg）', () => {
    m = makeMachine({ nvidia: true, tailscale: true, git: true });
    const r = spawnSync(
      testShell(),
      ['-c', `. '${join(repoRoot, 'deploy', 'install', 'lib.sh')}'\nIS_WSL=1\ndetect_nvidia_nodes`],
      { encoding: 'utf8', env: { PATH: m.bin, INSTALL_DEV_ROOT: m.dev } },
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });
});

describe('GPU', () => {
  it('GPUがなければcpuの変種にし、変換ができない旨を警告して、終了コード2', () => {
    m = makeMachine({ tailscale: true, git: true });
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(2);
    expect(r.out).toContain('GPUが見つかりません');
    expect(envValue(m, 'MIRUNE_WORKER_FLAVOR')).toBe('cpu');
    expect(envValue(m, 'COMPOSE_FILE')).toBe('compose.yml:compose.local.yml');
    expect(m.called(/docker run /)).toBe(false);
  });

  // /dev/driのレンダーノードと、そのGPUのPCIのベンダー（sysのclass/drm/<ノード>/device/vendor）を置く
  const putGpu = (mm: Machine, node: string, vendor: string) => {
    mkdirSync(join(mm.dev, 'dev', 'dri'), { recursive: true });
    writeFileSync(join(mm.dev, 'dev', 'dri', node), '');
    const dir = join(mm.sys, 'sys', 'class', 'drm', node, 'device');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'vendor'), `${vendor}\n`);
  };

  it('IntelのGPU（ベンダー0x8086）はintelの変種にし、renderのGIDを .envに書く（準備中の警告は出さない）', () => {
    m = makeMachine({ tailscale: true, git: true });
    putGpu(m, 'renderD128', '0x8086');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    expect(envValue(m, 'MIRUNE_WORKER_FLAVOR')).toBe('intel');
    expect(envValue(m, 'MIRUNE_RENDER_GID')).toBe('109');
    expect(envValue(m, 'COMPOSE_FILE')).toBe('compose.yml:compose.local.yml:compose.intel.yml');
    expect(r.out).toContain(
      'IntelのGPU（/dev/dri）があります（変換と再生にQSVとVA-APIを使用します）',
    );
    expect(r.out).not.toContain('準備中');
    // レンダーノードが1つなら、ノードは書かない
    expect(envValue(m, 'MIRUNE_RENDER_NODE')).toBeUndefined();
  });

  it('AMDのGPU（ベンダー0x1002）はamdの変種にし、compose.amd.ymlを重ねる', () => {
    m = makeMachine({ tailscale: true, git: true });
    putGpu(m, 'renderD128', '0x1002');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    expect(envValue(m, 'MIRUNE_WORKER_FLAVOR')).toBe('amd');
    expect(envValue(m, 'MIRUNE_RENDER_GID')).toBe('109');
    expect(envValue(m, 'COMPOSE_FILE')).toBe('compose.yml:compose.local.yml:compose.amd.yml');
    expect(r.out).toContain('AMDのGPU（/dev/dri）があります（変換と再生にVA-APIを使用します）');
    expect(r.out).not.toContain('準備中');
  });

  it('仮想マシンの仮想のGPU（virtio-gpuなど、ベンダーがIntelでもAMDでもない）は、/dev/driがあってもGPUとみなさない', () => {
    m = makeMachine({ tailscale: true, git: true });
    putGpu(m, 'renderD128', '0x1af4');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(2);
    expect(envValue(m, 'MIRUNE_WORKER_FLAVOR')).toBe('cpu');
    expect(r.out).toContain('GPUが見つかりません');
    expect(r.out).toContain('IntelとAMDのGPUではありません');
  });

  it('/dev/driだけでsysのベンダーが読めなければ（ドライバーの付いていない機器など）、GPUとみなさない', () => {
    m = makeMachine({ tailscale: true, git: true });
    mkdirSync(join(m.dev, 'dev', 'dri'), { recursive: true });
    writeFileSync(join(m.dev, 'dev', 'dri', 'renderD128'), '');
    m.run(['--yes', ...standardSets(m)]);
    expect(envValue(m, 'MIRUNE_WORKER_FLAVOR')).toBe('cpu');
  });

  it('IntelとAMDの両方があれば、既定はintel。GPU=amdを指定すれば、そのGPUのレンダーノードを .envに書く（ノードが複数のとき）', () => {
    m = makeMachine({ tailscale: true, git: true });
    putGpu(m, 'renderD128', '0x8086');
    putGpu(m, 'renderD129', '0x1002');
    let r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    expect(envValue(m, 'MIRUNE_WORKER_FLAVOR')).toBe('intel');
    expect(envValue(m, 'MIRUNE_RENDER_NODE')).toBe('/dev/dri/renderD128');
    r = m.run(['--yes', ...standardSets(m, { GPU: 'amd' })]);
    expect(envValue(m, 'MIRUNE_WORKER_FLAVOR')).toBe('amd');
    expect(envValue(m, 'MIRUNE_RENDER_NODE')).toBe('/dev/dri/renderD129');
  });

  it('GPUにamdを指定して/dev/driがなければ停止する', () => {
    m = makeMachine({ tailscale: true, git: true });
    const r = m.run(['--yes', ...standardSets(m, { GPU: 'amd' })]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('GPUにamdを指定されましたが、/dev/dri が見つかりません');
  });

  it('GPU=noneの指定なら、Toolkitがなくても止まらない', () => {
    m = standard();
    m.put('runtimes', '{"runc":{}}\n');
    const r = m.run(['--yes', ...standardSets(m, { GPU: 'none' })]);
    expect(r.status).toBe(2);
    expect(envValue(m, 'MIRUNE_WORKER_FLAVOR')).toBe('cpu');
  });
});

describe('置き場の検証と勧め方', () => {
  it('バックアップがデータベースと同じディスクなら停止する', () => {
    m = standard();
    const r = m.run(['--yes', ...standardSets(m, { BACKUP_ROOT: `${m.data}/backup` })]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('データベースの置き場所');
    expect(r.out).toContain('と同じディスクです');
    expect(r.out).not.toContain('インストールする内容');
    expect(m.called(/^sudo /)).toBe(false);
    expect(m.called(/docker compose (build|up)/)).toBe(false);
  });

  describe('ディスクが1本のマシン', () => {
    beforeEach(() => {
      m = standard();
      m.put('mounts', '/ 100 41943040\n');
      m.put(
        'lsblk.out',
        'NAME="vda1" PKNAME="vda" TYPE="part" ROTA="0" SIZE="68719476736" MOUNTPOINT="/" MODEL=""\n',
      );
    });

    it('--yesでは、質問の途中（要約の前）で、許す指定の案内つきで停止する', () => {
      const r = m.run(['--yes', '--set', `DATA_DIR=${m.data}`]);
      expect(r.status).toBe(1);
      // 利用者が答えていない既定値は「おすすめの場所」と呼ぶ
      expect(r.out).toContain(`おすすめの場所（${m.data}/backup）は、データベース`);
      expect(r.out).toContain('と同じディスクのため使用できません');
      expect(r.out).toContain('--set ALLOW_BACKUP_SAME_DISK=yes');
      expect(r.out).not.toContain('インストールする内容');
    });

    it('ALLOW_BACKUP_SAME_DISK=yesなら、同じディスクに置き、警告に出す', () => {
      const r = m.run([
        '--yes',
        '--set',
        `DATA_DIR=${m.data}`,
        '--set',
        'ALLOW_BACKUP_SAME_DISK=yes',
      ]);
      expect(r.status).toBe(2);
      expect(r.out).toContain('同じディスクに配置しました（試し用）');
      expect(r.out).toContain('バックアップも失われます');
      expect(envValue(m, 'MIRUNE_BACKUP_ROOT')).toBe(`${m.data}/backup`);
      expect(envValue(m, 'MIRUNE_ALLOW_BACKUP_SAME_DISK')).toBe('yes');
      // 見張るディスクがないため、見張りは聞かず、置かない
      expect(r.out).toContain('監視（systemd）は配置しません');
    });

    it('対話では、通らない既定値を示さず、「同じディスクに置く」で許せる。監視も聞かない', () => {
      const input = ['', '', '', '', '同じディスクに置く', ...Array<string>(30).fill('')].join(
        '\n',
      );
      const r = m.run(['--set', `DATA_DIR=${m.data}`], input + '\n');
      expect(r.status).toBe(2);
      // 見出しを先に出し、そのあとに、おすすめの場所が使えない理由を出す
      const head = r.out.indexOf(
        '設定と番組情報のバックアップの保存先（データベースとは別のディスク）',
      );
      const why = r.out.indexOf('おすすめの場所（');
      expect(head).toBeGreaterThan(-1);
      expect(why).toBeGreaterThan(head);
      expect(r.out).toContain('と同じディスクのため使用できません');
      expect(r.out).not.toContain('データベースとは別のディスク） [');
      expect(r.out).not.toContain('監視（systemdのタイマー）を配置しますか');
      expect(envValue(m, 'MIRUNE_ALLOW_BACKUP_SAME_DISK')).toBe('yes');
    });
  });

  it('対話で同じディスクを答えると、理由を言ってその場で聞き修正する', () => {
    m = standard();
    const input = [
      '',
      '',
      '',
      '',
      `${m.data}/backup`,
      `${m.hdd}/mine/backup`,
      ...Array<string>(30).fill(''),
    ].join('\n');
    const r = m.run(['--set', `DATA_DIR=${m.data}`], input + '\n');
    expect(r.status).toBe(0);
    expect(r.out).toContain('と同じディスクです');
    expect(envValue(m, 'MIRUNE_BACKUP_ROOT')).toBe(`${m.hdd}/mine/backup`);
    expect(envValue(m, 'MIRUNE_ALLOW_BACKUP_SAME_DISK')).toBeUndefined();
  });

  it('既定の置き場は、最も大きいHDDの下を勧める', () => {
    m = standard();
    const r = m.run(['--yes', '--set', `DATA_DIR=${m.data}`, '--dry-run']);
    expect(r.status).toBe(0);
    expect(r.out).toContain(`全録の録画            ${m.hdd}/mirune/ring`);
    expect(r.out).toContain(`バックアップ          ${m.hdd}/mirune/backup`);
    expect(r.out).toContain('HDD  容量2.7 TB');
  });

  it('HDDがなければ全録の置き場をSSDに置き、寿命への警告を出す', () => {
    m = standard();
    m.put(
      'lsblk.out',
      'NAME="vda1" PKNAME="vda" TYPE="part" ROTA="0" SIZE="68719476736" MOUNTPOINT="/" MODEL=""\n',
    );
    const r = m.run([
      '--yes',
      '--set',
      `DATA_DIR=${m.data}`,
      '--set',
      `BACKUP_ROOT=${m.hdd}/backup`,
      '--dry-run',
    ]);
    expect(r.out).toContain('SSDの寿命を縮めます');
    expect(r.out).toContain(`全録の録画            ${m.data}/ring`);
  });

  it('仮想ディスクの回転の印（ROTA=1）は信用せず「不明」にする。ROTA=0はSSD', () => {
    m = standard();
    m.put(
      'lsblk.out',
      [
        'NAME="vda" PKNAME="" TYPE="disk" ROTA="1" SIZE="68719476736" MOUNTPOINT="" MODEL=""',
        'NAME="vda1" PKNAME="vda" TYPE="part" ROTA="1" SIZE="68719476736" MOUNTPOINT="/" MODEL=""',
        'NAME="sdb" PKNAME="" TYPE="disk" ROTA="1" SIZE="536870912000" MOUNTPOINT="" MODEL="QEMU HARDDISK"',
        `NAME="sdb1" PKNAME="sdb" TYPE="part" ROTA="1" SIZE="536870912000" MOUNTPOINT="${m.hdd}" MODEL=""`,
        '',
      ].join('\n'),
    );
    const r = m.run(['--yes', '--set', `DATA_DIR=${m.data}`, '--dry-run']);
    expect(r.out).toContain('/  不明  容量64.0 GB');
    expect(r.out).toContain(`${m.hdd}  不明  容量500 GB`);
    // HDDがなくても、ルート以外の「不明」のディスクがあれば、そこを勧める
    expect(r.out).toContain(`全録の録画            ${m.hdd}/mirune/ring`);
  });
});
