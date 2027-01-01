import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeMachine, repoRoot, standard, standardSets, testShell, type Machine } from './harness';

/*
 * 本物のdocker composeに通す試験。DockerのComposeプラグインがなければ飛ばす（設定の解釈だけで、デーモンには触れない）。
 * - image: の前置き（MIRUNE_IMAGE_PREFIX）が空のとき、前置きのない定義と同じ文字列・同じconfig-hashになる
 *   （前置きを使わない環境で、全録mirakc-aが作り直されない根拠）
 * - インストーラーが生成したcompose.local.ymlが、手書きのPT3＋カードリーダーの重ね（testdata/compose.pt3-cardreader.yml）と同じconfig-hashになる
 *   （手で作った環境をインストーラーの管理に移しても全録が途切れない根拠。docs/design/installer.md §6.2の手順4）
 */

const deploy = join(repoRoot, 'deploy');
const golden = join(deploy, 'install', 'testdata', 'compose.pt3-cardreader.yml');
const available = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0;

// 環境のCOMPOSE_*・MIRUNE_* は引き継がない
const baseEnv = (): Record<string, string> => {
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^(COMPOSE_|MIRUNE_|POSTGRES_)/.test(k)) e[k] = v;
  }
  return e;
};
const requiredEnv = { POSTGRES_PASSWORD: 'test-only-value', MIRUNE_BACKUP_ROOT: '/srv/backup' };

function dc(args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
  const r = spawnSync('docker', ['compose', ...args], {
    encoding: 'utf8',
    cwd: opts.cwd ?? deploy,
    env: { ...baseEnv(), ...opts.env },
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

/** `config --hash`の「サービス ハッシュ」を { サービス: ハッシュ } にする */
function hashes(files: string[], services = '*', extra: Record<string, string> = {}) {
  const f = files.flatMap((p) => ['-f', p]);
  const r = dc(
    ['--project-directory', deploy, '--profile', '*', ...f, 'config', '--hash', services],
    {
      env: { ...requiredEnv, ...extra },
    },
  );
  expect(r.status, r.err).toBe(0);
  return Object.fromEntries(
    r.out
      .trim()
      .split('\n')
      .map((l) => l.split(' ') as [string, string]),
  );
}

function renderLocal(vars: string) {
  const r = spawnSync(
    testShell(),
    ['-c', `. '${join(deploy, 'install', 'lib.sh')}'\n${vars}\nrender_compose_local`],
    {
      encoding: 'utf8',
    },
  );
  expect(r.status).toBe(0);
  return r.stdout;
}

describe.skipIf(!available)('置き場所のバインド（docs/design/installer.md §17.1）', () => {
  it('全録の録画・変換済み・バックアップは、どのサービスでも元の場所を作らない（create_host_path: false）。目印の鍵を渡す', () => {
    const r = dc(['--project-directory', deploy, '--profile', '*', 'config', '--format', 'json'], {
      env: {
        ...requiredEnv,
        MIRUNE_RING_ROOT: '/srv/hdd/mirune/ring',
        MIRUNE_ARCHIVE_ROOT: '/srv/hdd/mirune/archive',
        MIRUNE_STORAGE_MARKERS: 'ring,archive,backup',
        MIRUNE_INSTALL_ID: 'abc123',
      },
    });
    expect(r.status, r.err).toBe(0);
    const config = JSON.parse(r.out) as {
      services: Record<
        string,
        {
          environment?: Record<string, string>;
          volumes?: {
            type: string;
            source: string;
            target: string;
            bind?: { create_host_path?: boolean };
          }[];
        }
      >;
    };
    const seen: string[] = [];
    for (const [name, svc] of Object.entries(config.services)) {
      for (const v of svc.volumes ?? []) {
        if (!/^\/srv\/mirune\/(ring|archive|backup)$/.test(v.target)) continue;
        seen.push(`${name}:${v.target}`);
        expect(v.type, `${name} ${v.target}`).toBe('bind');
        expect(v.bind?.create_host_path, `${name} ${v.target}`).toBe(false);
      }
    }
    expect(seen.sort()).toEqual(
      [
        'admin:/srv/mirune/archive',
        'admin:/srv/mirune/backup',
        'mirakc-a:/srv/mirune/ring',
        'mirakc-b:/srv/mirune/archive',
        'reset:/srv/mirune/archive',
        'reset:/srv/mirune/backup',
        'reset:/srv/mirune/ring',
        'web:/srv/mirune/archive',
        'web:/srv/mirune/backup',
        'worker:/srv/mirune/archive',
        'worker:/srv/mirune/backup',
        'worker:/srv/mirune/ring',
      ].sort(),
    );
    for (const name of ['mirakc-a', 'mirakc-b', 'worker']) {
      expect(config.services[name]?.environment?.MIRUNE_STORAGE_MARKERS, name).toBe(
        'ring,archive,backup',
      );
      expect(config.services[name]?.environment?.MIRUNE_INSTALL_ID, name).toBe('abc123');
    }
  });
});

describe.skipIf(!available)('見張りのコンテナ（guard。docs/design/installer.md §17.4）', () => {
  const guardConfig = () => {
    const r = dc(['--project-directory', deploy, '--profile', '*', 'config', '--format', 'json'], {
      env: requiredEnv,
    });
    expect(r.status, r.err).toBe(0);
    interface Vol {
      type: string;
      source: string;
      target: string;
      bind?: Record<string, unknown>;
    }
    const svc = (
      JSON.parse(r.out) as {
        services: Record<string, { volumes?: Vol[]; ports?: unknown[]; restart?: string }>;
      }
    ).services.guard;
    expect(svc).toBeDefined();
    return svc!;
  };

  it('録画の書き出し用の置き場所は、worker・admin・resetのみに渡し、元の場所を作る（create_host_path: true）', () => {
    const r = dc(['--project-directory', deploy, '--profile', '*', 'config', '--format', 'json'], {
      env: { ...requiredEnv, MIRUNE_EXPORT_ROOT: '/srv/nas-export' },
    });
    expect(r.status, r.err).toBe(0);
    const config = JSON.parse(r.out) as {
      services: Record<
        string,
        { volumes?: { source: string; target: string; bind?: { create_host_path?: boolean } }[] }
      >;
    };
    const seen: string[] = [];
    for (const [name, svc] of Object.entries(config.services)) {
      for (const v of svc.volumes ?? []) {
        if (v.target !== '/srv/mirune/export') continue;
        seen.push(name);
        expect(v.source, name).toBe('/srv/nas-export');
        // 新しいComposeは既定値のtrueを出力から省くので、falseでないことを確かめる
        expect(v.bind?.create_host_path, name).not.toBe(false);
      }
    }
    expect(seen.sort()).toEqual(['admin', 'reset', 'worker']);
  });
  it('docker.sockと、後からのマウントが見えるホストの/（読み取り）を渡す。置き場所のバインドと待ち受けのポートは持たない', () => {
    const g = guardConfig();
    const vols = g.volumes ?? [];
    expect(
      vols.some((v) => v.source === '/var/run/docker.sock' && v.target === '/var/run/docker.sock'),
    ).toBe(true);
    const host = vols.find((v) => v.target === '/host');
    expect(host).toMatchObject({
      type: 'bind',
      source: '/',
      read_only: true,
      bind: { propagation: 'rslave', create_host_path: false },
    });
    expect(vols.filter((v) => v.target.startsWith('/srv/mirune/'))).toEqual([]);
    expect(g.ports ?? []).toEqual([]);
    expect(g.restart).toBe('unless-stopped');
  });
  it('ディスクの作業の特権コンテナに、guardと同じイメージを渡す（docs/design/disk-wizard.md §3.2）', () => {
    const r = dc(['--project-directory', deploy, '--profile', '*', 'config', '--format', 'json'], {
      env: requiredEnv,
    });
    expect(r.status, r.err).toBe(0);
    const g = (
      JSON.parse(r.out) as {
        services: Record<
          string,
          { image?: string; environment?: Record<string, string>; privileged?: boolean }
        >;
      }
    ).services.guard!;
    expect(g.environment?.MIRUNE_GUARD_IMAGE).toBe(g.image);
    // guard自身は特権にしない
    expect(g.privileged ?? false).toBe(false);
  });

  it('表示用のバージョン（MIRUNE_APP_VERSION）が変わっても、全録（mirakc-a）などのconfig-hashは変わらない', () => {
    const files = [join(deploy, 'compose.yml'), join(deploy, 'compose.nvidia.yml')];
    const before = hashes(files);
    const after = hashes(files, '*', { MIRUNE_APP_VERSION: '9.9.9' });
    expect(after).toEqual(before);
    expect(after['mirakc-a']).toBeDefined();
  });

  it('新しいバージョンの取得元（MIRUNE_RELEASE_*）はworkerのみに渡り、全録などのconfig-hashは変わらない', () => {
    const files = [join(deploy, 'compose.yml'), join(deploy, 'compose.nvidia.yml')];
    const env = {
      MIRUNE_RELEASE_PROVIDER: 'gitlab',
      MIRUNE_RELEASE_REPO: 'group/mirune',
      MIRUNE_RELEASE_BASE_URL: 'https://gitlab.example.com',
      MIRUNE_RELEASE_TOKEN: 'test-only-token',
    };
    const before = hashes(files);
    const after = hashes(files, '*', env);
    const changed = Object.keys(before).filter((service) => before[service] !== after[service]);
    expect(changed).toEqual(['worker']);
  });

  it('guardを足しても、全録（mirakc-a）と予約・視聴（mirakc-b）のconfig-hashは変わらない', () => {
    const real = readFileSync(join(deploy, 'compose.yml'), 'utf8');
    const without = real.replace(
      /\n {2}# 録画用のディスクの見張り[\s\S]*?\nvolumes:\n {2}guard-state:\n/,
      '\nvolumes:\n',
    );
    expect(without).not.toBe(real);
    const dir = mkdtempSync(join(tmpdir(), 'mirune-guard-'));
    try {
      const f = join(dir, 'compose.yml');
      writeFileSync(f, without);
      const before = hashes([f]);
      const after = hashes([join(deploy, 'compose.yml')]);
      expect(before.guard).toBeUndefined();
      expect(after['mirakc-a']).toBe(before['mirakc-a']);
      expect(after['mirakc-b']).toBe(before['mirakc-b']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!available)(
  '置き場所の下に追加したディスクの伝わり方（docs/design/installer.md §17.6）',
  () => {
    const propagations = (extra: Record<string, string>) => {
      const r = dc(
        ['--project-directory', deploy, '--profile', '*', 'config', '--format', 'json'],
        {
          env: { ...requiredEnv, ...extra },
        },
      );
      expect(r.status, r.err).toBe(0);
      const config = JSON.parse(r.out) as {
        services: Record<
          string,
          {
            environment?: Record<string, string>;
            volumes?: { target: string; bind?: { propagation?: string } }[];
          }
        >;
      };
      const out = new Set<string>();
      for (const svc of Object.values(config.services)) {
        for (const v of svc.volumes ?? []) {
          if (/^\/srv\/mirune\/(ring|archive|backup)$/.test(v.target)) {
            out.add(v.bind?.propagation ?? '（なし）');
          }
        }
      }
      return { propagation: [...out], config };
    };

    it('既定はrprivate。MIRUNE_BIND_PROPAGATION=rslaveなら、すべての置き場所のバインドがrslaveになる', () => {
      expect(propagations({}).propagation).toEqual(['rprivate']);
      expect(propagations({ MIRUNE_BIND_PROPAGATION: 'rslave' }).propagation).toEqual(['rslave']);
    });

    it('管理コマンドにも、バックアップの置き場の目印の鍵を渡す', () => {
      const { config } = propagations({
        MIRUNE_STORAGE_MARKERS: 'backup',
        MIRUNE_INSTALL_ID: 'abc123',
      });
      expect(config.services.admin?.environment?.MIRUNE_STORAGE_MARKERS).toBe('backup');
      expect(config.services.admin?.environment?.MIRUNE_INSTALL_ID).toBe('abc123');
    });
  },
);

describe.skipIf(!available)(
  '検出したチューナーとカードリーダー（docs/design/installer.md §18）',
  () => {
    it('webに渡す。.envになければ空', () => {
      const read = (extra: Record<string, string>) => {
        const r = dc(['--project-directory', deploy, 'config', '--format', 'json', 'web'], {
          env: { ...requiredEnv, ...extra },
        });
        expect(r.status, r.err).toBe(0);
        return (JSON.parse(r.out) as { services: { web: { environment: Record<string, string> } } })
          .services.web.environment;
      };
      const env = read({ MIRUNE_DETECTED_CARD_READER: 'yes' });
      expect(env.MIRUNE_DETECTED_CARD_READER).toBe('yes');
      const none = read({});
      expect(none.MIRUNE_DETECTED_CARD_READER).toBe('');
    });
  },
);

describe.skipIf(!available)('docker compose config', () => {
  let tmp: string;
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), 'mirune-compose-'));
  });
  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('前置きが空ならimage: は前置きなしの文字列になり、指定すると前置きが付く', () => {
    const images = (env: Record<string, string>) => {
      const r = dc(
        [
          '--project-directory',
          deploy,
          '--profile',
          '*',
          '-f',
          'compose.yml',
          '-f',
          'compose.nvidia.yml',
          'config',
          '--images',
        ],
        { env: { ...requiredEnv, ...env } },
      );
      expect(r.status, r.err).toBe(0);
      return [...new Set(r.out.trim().split('\n'))].sort();
    };
    expect(images({})).toEqual([
      'mirune-asr:cuda',
      'mirune-guard:dev',
      'mirune-mirakc:dev',
      'mirune-web:dev',
      'mirune-worker:nvidia',
      'postgres:16',
      'redis:7',
    ]);
    expect(images({ MIRUNE_IMAGE_PREFIX: 'registry.example/team/' })).toEqual([
      'postgres:16',
      'redis:7',
      'registry.example/team/mirune-asr:cuda',
      'registry.example/team/mirune-guard:dev',
      'registry.example/team/mirune-mirakc:dev',
      'registry.example/team/mirune-web:dev',
      'registry.example/team/mirune-worker:nvidia',
    ]);
  });

  it('postgresは、接続の名前と切断を記録に残す設定で起動する（接続の行は残さない）', () => {
    const r = dc(['--project-directory', deploy, 'config', '--format', 'json', 'postgres'], {
      env: requiredEnv,
    });
    expect(r.status, r.err).toBe(0);
    const config = JSON.parse(r.out) as { services: { postgres: { command: string[] } } };
    const command = config.services.postgres.command;
    expect(command).toEqual(
      expect.arrayContaining(['log_line_prefix=%m [%p] %a %u@%d ', 'log_disconnections=on']),
    );
    expect(command).not.toContain('log_connections=on');
  });

  it('前置きの式を取り除いたcomposeと、すべてのサービスのconfig-hashが同じ（全録が作り直されない）', () => {
    const strip = (name: string) => {
      const text = readFileSync(join(deploy, name), 'utf8');
      expect(text).toContain('${MIRUNE_IMAGE_PREFIX:-}');
      const out = join(tmp, name);
      writeFileSync(out, text.replaceAll('${MIRUNE_IMAGE_PREFIX:-}', ''));
      return out;
    };
    const before = hashes([strip('compose.yml'), strip('compose.nvidia.yml')]);
    const after = hashes([join(deploy, 'compose.yml'), join(deploy, 'compose.nvidia.yml')]);
    expect(Object.keys(after).sort()).toEqual([
      'admin',
      'asr',
      'db-migrate',
      'guard',
      'mirakc-a',
      'mirakc-b',
      'postgres',
      'redis',
      'reset',
      'web',
      'worker',
    ]);
    expect(after).toEqual(before);
  });

  it('生成したcompose.local.ymlは、手書きの重ね（黄金ファイル）とmirakc-a・mirakc-bのconfig-hashが同じ', () => {
    const local = join(tmp, 'compose.local.yml');
    writeFileSync(local, renderLocal("USE_DVB=yes USE_CARD=yes USE_NODES=''"));
    const files = (second: string) => [
      join(deploy, 'compose.yml'),
      second,
      join(deploy, 'compose.nvidia.yml'),
    ];
    const handWritten = hashes(files(golden));
    const generated = hashes(files(local));
    expect(generated['mirakc-a']).toBe(handWritten['mirakc-a']);
    expect(generated['mirakc-b']).toBe(handWritten['mirakc-b']);
    expect(generated).toEqual(handWritten);
  });

  it('workerにGPUのデバイスを明記しても、全録（mirakc-a）と予約・視聴（mirakc-b）のconfig-hashは変わらず、workerにはdevices:が入る', () => {
    const plain = join(tmp, 'plain.yml');
    writeFileSync(plain, renderLocal("USE_DVB=yes USE_CARD=yes USE_NODES=''"));
    const withGpu = join(tmp, 'with-gpu.yml');
    writeFileSync(
      withGpu,
      renderLocal(
        "USE_DVB=yes USE_CARD=yes USE_NODES=''\nUSE_NVIDIA_NODES='/dev/nvidia0\n/dev/nvidiactl\n/dev/nvidia-uvm'",
      ),
    );
    const files = (second: string) => [
      join(deploy, 'compose.yml'),
      second,
      join(deploy, 'compose.nvidia.yml'),
    ];
    const before = hashes(files(plain));
    const after = hashes(files(withGpu));
    // 更新コマンドが全録を作り直すかの判定に使う値。GPUの明記を足しても作り直しにならない
    expect(after['mirakc-a']).toBe(before['mirakc-a']);
    expect(after['mirakc-b']).toBe(before['mirakc-b']);
    expect(after.web).toBe(before.web);
    expect(after.worker).not.toBe(before.worker);

    const config = dc(
      [
        '--project-directory',
        deploy,
        '--profile',
        '*',
        ...files(withGpu).flatMap((f) => ['-f', f]),
        'config',
        'worker',
      ],
      { env: requiredEnv },
    );
    expect(config.status, config.err).toBe(0);
    for (const node of ['nvidia0', 'nvidiactl', 'nvidia-uvm']) {
      expect(config.out).toContain(`source: /dev/${node}`);
    }
    // compose.nvidia.ymlのGPUの予約（deploy.resources）と両立する
    expect(config.out).toContain('driver: nvidia');
  });

  it.each(['intel', 'amd'])(
    'compose.%s.ymlは、workerに/dev/driとrenderのグループを渡し、ビルドの対象とイメージ（workerとadminとreset）をその変種にする',
    (flavor) => {
      const config = dc(
        [
          '--project-directory',
          deploy,
          '--profile',
          '*',
          '-f',
          join(deploy, 'compose.yml'),
          '-f',
          join(deploy, `compose.${flavor}.yml`),
          'config',
          '--format',
          'json',
        ],
        {
          env: {
            ...requiredEnv,
            MIRUNE_RENDER_GID: '109',
            MIRUNE_RENDER_NODE: '/dev/dri/renderD129',
          },
        },
      );
      expect(config.status, config.err).toBe(0);
      const services = (
        JSON.parse(config.out) as {
          services: Record<
            string,
            {
              image: string;
              build?: { target?: string };
              devices?: { source: string; target: string }[];
              group_add?: string[];
              environment?: Record<string, string>;
            }
          >;
        }
      ).services;
      const worker = services.worker;
      expect(worker?.build?.target).toBe(flavor);
      expect(worker?.image).toBe(`mirune-worker:${flavor}`);
      expect(worker?.devices?.map((d) => d.source)).toEqual(['/dev/dri']);
      expect(worker?.group_add).toEqual(['video', '109']);
      expect(worker?.environment?.MIRUNE_RENDER_NODE).toBe('/dev/dri/renderD129');
      expect(services.admin?.image).toBe(`mirune-worker:${flavor}`);
      expect(services.reset?.image).toBe(`mirune-worker:${flavor}`);
    },
  );

  it('インストール済みの判定に使うmirakc_a_hash（recordingを有効にする）が、nvidiaあり・なしとも 手書きの重ねと生成物で同じ値を返す', () => {
    const local = join(tmp, 'compose.local.yml');
    writeFileSync(local, renderLocal("USE_DVB=yes USE_CARD=yes USE_NODES=''"));
    const envFile = join(tmp, 'env');
    writeFileSync(envFile, 'POSTGRES_PASSWORD=test-only-value\nMIRUNE_BACKUP_ROOT=/srv/backup\n');
    const hashOf = (...files: string[]) => {
      const r = spawnSync(
        testShell(),
        [
          '-c',
          `. '${join(deploy, 'install', 'lib.sh')}'\nDEPLOY_DIR='${deploy}'\nmirakc_a_hash '${envFile}' '${files.join('\n')}'`,
        ],
        { encoding: 'utf8', env: baseEnv() },
      );
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.trim();
    };
    const base = join(deploy, 'compose.yml');
    const nvidia = join(deploy, 'compose.nvidia.yml');
    const handWritten = golden;
    const withNvidia = hashOf(base, handWritten, nvidia);
    expect(withNvidia).toMatch(/^[0-9a-f]{64}$/);
    expect(hashOf(base, local, nvidia)).toBe(withNvidia);
    // nvidiaなしでも、手書きの重ねと生成物は同じ（workerの変種はmirakc-aに影響しない）
    const withoutNvidia = hashOf(base, handWritten);
    expect(hashOf(base, local)).toBe(withoutNvidia);
    // mirakc-aの定義に効く違い（録画の置き場）があれば、値が変わる
    writeFileSync(
      envFile,
      'POSTGRES_PASSWORD=test-only-value\nMIRUNE_BACKUP_ROOT=/srv/backup\nMIRUNE_RING_ROOT=/srv/other\n',
    );
    expect(hashOf(base, local, nvidia)).not.toBe(withNvidia);
  });

  it('生成したcompose.local.yml（px4のノード、カードリーダーのみ、空）もcomposeに通る', () => {
    for (const vars of [
      "USE_DVB=no USE_CARD=yes USE_NODES='/dev/px4video0 244\n/dev/px4video1 244'",
      "USE_DVB=no USE_CARD=yes USE_NODES=''",
      "USE_DVB=no USE_CARD=no USE_NODES=''",
    ]) {
      const local = join(tmp, 'variant.yml');
      writeFileSync(local, renderLocal(vars));
      const r = dc(
        [
          '--project-directory',
          deploy,
          '--profile',
          '*',
          '-f',
          'compose.yml',
          '-f',
          local,
          'config',
        ],
        { env: requiredEnv },
      );
      expect(r.status, r.err).toBe(0);
      if (vars.includes('px4video0')) {
        expect(r.out).toContain('source: /dev/px4video0');
        expect(r.out).toContain('c 244:* rmw');
      }
    }
  });
});

describe.skipIf(!available)('インストーラーが生成した設定（.envとCOMPOSE_FILE）', () => {
  let m: Machine;
  afterAll(() => {
    m.cleanup();
  });

  it('生成した .envのみでdocker compose configが通り、COMPOSE_FILEの重ねどおりに解決される', () => {
    m = standard();
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    // 試験のmachineのdeploy/ にあるcompose.ymlなどを、生成した .envで解決する（引数なし）
    const c = dc(['--profile', '*', 'config', '--images'], { cwd: m.deploy });
    expect(c.status, c.err).toBe(0);
    expect(c.out).toContain('mirune-worker:nvidia');
    const svc = dc(['config', '--services'], { cwd: m.deploy });
    expect(svc.out.split('\n')).toContain('mirakc-b');
    expect(svc.out.split('\n')).not.toContain('mirakc-a');
    const all = dc(['--profile', '*', 'config'], { cwd: m.deploy });
    expect(all.out).toContain('/dev/dvb');
    expect(all.out).toContain('c 212:* rmw');
  });

  it('GPUなし・チューナーなしの構成でも通る', () => {
    const m2 = makeMachine({ tailscale: true, git: true });
    try {
      expect(m2.run(['--yes', ...standardSets(m2)]).status).toBe(2);
      const c = dc(['--profile', '*', 'config', '--images'], { cwd: m2.deploy });
      expect(c.status, c.err).toBe(0);
      expect(c.out).toContain('mirune-worker:cpu');
    } finally {
      m2.cleanup();
    }
  });
});

describe.skipIf(!available)('本物のdockerの出力', () => {
  it('前提の確認が、本物のdockerのバージョンの書式を読み取れる', () => {
    const m = makeMachine({ realDocker: true });
    try {
      const r = m.run(['--check']);
      // 手元のほかの状態（ポート、GPUなど）には依存しない。バージョンの判定だけを見る
      expect(r.out).toMatch(/Docker Engine \d+\.\d+/);
      expect(r.out).toMatch(/Docker Compose v?\d+\.\d+/);
    } finally {
      m.cleanup();
    }
  });
});

describe.skipIf(!available)(
  '音声の文字起こし（asr。docs/design/transcript-search.md §7.1）',
  () => {
    const base = [join(deploy, 'compose.yml')];
    const nvidia = [...base, join(deploy, 'compose.nvidia.yml')];
    interface Svc {
      image: string;
      build?: { target?: string };
      ports?: unknown;
      volumes?: { target: string }[];
      mem_limit?: unknown;
      deploy?: { resources?: { reservations?: { devices?: { driver: string }[] } } };
      healthcheck?: { test: string[] };
      environment: Record<string, string>;
      depends_on?: Record<string, unknown>;
    }
    const services = (files: string[], profiles: string[], env: Record<string, string> = {}) => {
      const r = dc(
        [
          '--project-directory',
          deploy,
          ...profiles.flatMap((p) => ['--profile', p]),
          ...files.flatMap((f) => ['-f', f]),
          'config',
          '--format',
          'json',
        ],
        { env: { ...requiredEnv, ...env } },
      );
      expect(r.status, r.err).toBe(0);
      return (JSON.parse(r.out) as { services: { asr: Svc; worker: Svc; admin: Svc } }).services;
    };

    it('profile asrがなければ起こさない（引数なしのup -d・buildに巻き込まれない）', () => {
      expect(Object.keys(services(nvidia, []))).not.toContain('asr');
      expect(Object.keys(services(base, []))).not.toContain('asr');
    });

    it('profile asrで、cpuのイメージを作り、録画の置き場は見せず、モデルの置き場だけをマウントする', () => {
      const asr = services(base, ['asr']).asr;
      expect(asr.image).toBe('mirune-asr:cpu');
      expect(asr.build?.target).toBe('cpu');
      expect(asr.ports).toBeUndefined(); // ホストには公開しない
      expect(asr.volumes?.map((v) => v.target)).toEqual(['/var/lib/mirune/asr-models']);
      expect(asr.mem_limit).toBeDefined();
      expect(asr.deploy?.resources?.reservations?.devices).toBeUndefined();
    });

    it('compose.nvidia.ymlの重ねで、cudaのイメージとGPUになる。workerのGPUの扱いは変わらない', () => {
      const s = services(nvidia, ['asr']);
      expect(s.asr.image).toBe('mirune-asr:cuda');
      expect(s.asr.build?.target).toBe('cuda');
      expect(s.asr.deploy?.resources?.reservations?.devices?.[0]?.driver).toBe('nvidia');
      expect(s.asr.healthcheck?.test).toContain('nvidia-smi');
      expect(s.worker.image).toBe('mirune-worker:nvidia');
    });

    it('workerにはMIRUNE_ASR_URLを渡す（空なら文字起こしを受けない）。asrへのdepends_onは付けない', () => {
      expect(services(base, []).worker.environment.MIRUNE_ASR_URL).toBe('');
      const w = services(base, [], { MIRUNE_ASR_URL: 'http://asr:9200' }).worker;
      expect(w.environment.MIRUNE_ASR_URL).toBe('http://asr:9200');
      expect(Object.keys(w.depends_on ?? {})).not.toContain('asr');
    });

    it('管理コマンド（admin）にも作業領域のマウントとMIRUNE_ASR_URLを渡す（transcripts run --dry-runのPCM用）', () => {
      const a = services(base, ['tools'], { MIRUNE_ASR_URL: 'http://asr:9200' }).admin;
      expect(a.environment.MIRUNE_ASR_URL).toBe('http://asr:9200');
      expect(a.environment.MIRUNE_WORK_DIR).toBe('/var/lib/mirune/work');
      expect(JSON.stringify(a.volumes)).toContain('/var/lib/mirune/work');
    });
  },
);
