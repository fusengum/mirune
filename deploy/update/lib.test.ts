import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/*
 * 全録（mirakc-a）に変更があるかの判定（lib.sh）。dockerは使わず、判定に渡す値だけで確かめる。
 */

const here = dirname(fileURLToPath(import.meta.url));
const libSh = join(here, 'lib.sh');

let root: string;
let image: string;
let state: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mirune-update-lib-'));
  image = join(root, 'mirakc');
  state = join(root, 'state');
  mkdirSync(image, { recursive: true });
  writeFileSync(join(image, 'Dockerfile'), 'FROM mirakc\n');
  writeFileSync(join(image, 'lib.sh'), 'echo lib\n');
  writeFileSync(join(image, 'entrypoint.sh'), 'echo entry\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** lib.shの関数を呼ぶ。標準出力・終了コード */
function lib(script: string, env: Record<string, string> = {}, input?: string) {
  const r = spawnSync('sh', ['-c', `. "${libSh}"; ${script}`], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', ...env },
    ...(input === undefined ? {} : { input }),
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const report = (running: string, built: string, runHash: string, curHash: string) =>
  lib(`a_change_report "${running}" "${built}" "${runHash}" "${curHash}" "${image}" "${state}"`)
    .stdout.split('\n')
    .filter((l) => l !== '');

describe('compare_values（イメージの指紋と定義のハッシュ）', () => {
  it('同じなら0', () => {
    expect(lib('compare_values sha256:aaa sha256:aaa').status).toBe(0);
  });
  it('違えば1', () => {
    expect(lib('compare_values sha256:aaa sha256:bbb').status).toBe(1);
  });
  it('どちらかが空なら2（比べられない）', () => {
    expect(lib('compare_values "" sha256:bbb').status).toBe(2);
    expect(lib('compare_values sha256:aaa ""').status).toBe(2);
  });
});

describe('image_fingerprintとイメージの基準', () => {
  /** 差し替えのdocker：image inspectの出力を、環境変数FAKE_INSPECTの内容にする（空なら失敗） */
  function withFakeDocker(script: string, inspect: string) {
    const bin = join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, 'docker'),
      '#!/bin/sh\n[ -n "$FAKE_INSPECT" ] && printf "%s" "$FAKE_INSPECT" || exit 1\n',
    );
    chmodSync(join(bin, 'docker'), 0o755);
    return lib(script, { PATH: `${bin}:${process.env.PATH ?? ''}`, FAKE_INSPECT: inspect });
  }

  it('同じ中身なら同じ、層か設定が違えば違う指紋になる', () => {
    const a = withFakeDocker('image_fingerprint x', '["sha256:l1"] ["/entry"]').stdout.trim();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(withFakeDocker('image_fingerprint y', '["sha256:l1"] ["/entry"]').stdout.trim()).toBe(a);
    expect(
      withFakeDocker('image_fingerprint x', '["sha256:l2"] ["/entry"]').stdout.trim(),
    ).not.toBe(a);
    expect(
      withFakeDocker('image_fingerprint x', '["sha256:l1"] ["/other"]').stdout.trim(),
    ).not.toBe(a);
  });

  it('イメージを確認できなければ失敗する（出力なし）', () => {
    const r = withFakeDocker('image_fingerprint x', '');
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe('');
  });

  it('基準は記録するまで空で、記録すれば読める', () => {
    expect(lib(`read_image_baseline "${state}"`).stdout).toBe('');
    expect(lib(`record_image_baseline "${state}" abc123`).status).toBe(0);
    expect(lib(`read_image_baseline "${state}"`).stdout.trim()).toBe('abc123');
  });
});

describe('dir_fingerprint（deploy/mirakc/ の指紋）', () => {
  const fp = () => lib(`dir_fingerprint "${image}"`).stdout.trim();

  it('中身が同じなら同じ、変更されると変更される', () => {
    const before = fp();
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    expect(fp()).toBe(before);
    writeFileSync(join(image, 'entrypoint.sh'), 'echo changed\n');
    expect(fp()).not.toBe(before);
  });

  it('ファイルが増える・名前が変更されると変更される', () => {
    const before = fp();
    writeFileSync(join(image, 'extra.sh'), '');
    expect(fp()).not.toBe(before);
  });

  it('イメージに入らないファイル（テスト、package.json、node_modules）は見ない', () => {
    const before = fp();
    writeFileSync(join(image, 'lib.test.ts'), 'x');
    writeFileSync(join(image, 'package.json'), '{}');
    writeFileSync(join(image, 'tsconfig.json'), '{}');
    writeFileSync(join(image, 'vitest.config.ts'), 'x');
    mkdirSync(join(image, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(join(image, 'node_modules', 'dep', 'index.js'), 'x');
    expect(fp()).toBe(before);
  });

  it('ディレクトリがなければ失敗する', () => {
    expect(lib(`dir_fingerprint "${root}/none"`).status).not.toBe(0);
  });
});

describe('mirakc_build_hash（イメージのラベルに導入する指紋）', () => {
  const hash = () => lib(`mirakc_build_hash "${image}"`).stdout.trim();

  it('同じ中身なら同じ値、1バイト変更されると違う値', () => {
    const before = hash();
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    expect(hash()).toBe(before);
    writeFileSync(join(image, 'entrypoint.sh'), 'echo entrz\n');
    expect(hash()).not.toBe(before);
  });

  it('ラベルがなければ空を返す（古いイメージは「違う」になる）', () => {
    const bin = join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\necho "$FAKE_LABEL"\n');
    chmodSync(join(bin, 'docker'), 0o755);
    const path = `${bin}:${process.env.PATH ?? ''}`;
    expect(lib('container_build_hash abc', { PATH: path, FAKE_LABEL: 'h1' }).stdout.trim()).toBe(
      'h1',
    );
    expect(lib('container_build_hash abc', { PATH: path, FAKE_LABEL: '' }).stdout.trim()).toBe('');
  });
});

describe('compare_filesとrecord_files_baseline', () => {
  it('記録がなければ2', () => {
    expect(lib(`compare_files "${state}" "${image}"`).status).toBe(2);
  });
  it('記録した直後は0、deploy/mirakc/ が変更されると1', () => {
    expect(lib(`record_files_baseline "${state}" "${image}"`).status).toBe(0);
    expect(lib(`compare_files "${state}" "${image}"`).status).toBe(0);
    writeFileSync(join(image, 'Dockerfile'), 'FROM mirakc:next\n');
    expect(lib(`compare_files "${state}" "${image}"`).status).toBe(1);
  });
});

describe('a_change_report', () => {
  it('3つとも同じなら何も出さない', () => {
    lib(`record_files_baseline "${state}" "${image}"`);
    expect(report('sha256:a', 'sha256:a', 'h1', 'h1')).toEqual([]);
  });

  it('イメージIDが違う', () => {
    lib(`record_files_baseline "${state}" "${image}"`);
    expect(report('sha256:a', 'sha256:b', 'h1', 'h1')).toEqual(['changed:image']);
  });

  it('composeの定義のハッシュが違う', () => {
    lib(`record_files_baseline "${state}" "${image}"`);
    expect(report('sha256:a', 'sha256:a', 'h1', 'h2')).toEqual(['changed:definition']);
  });

  it('deploy/mirakc/ が変更された', () => {
    lib(`record_files_baseline "${state}" "${image}"`);
    writeFileSync(join(image, 'lib.sh'), 'echo changed\n');
    expect(report('sha256:a', 'sha256:a', 'h1', 'h1')).toEqual(['changed:files']);
  });

  it('複数が同時に変更される', () => {
    lib(`record_files_baseline "${state}" "${image}"`);
    writeFileSync(join(image, 'lib.sh'), 'echo changed\n');
    expect(report('sha256:a', 'sha256:b', 'h1', 'h2')).toEqual([
      'changed:image',
      'changed:definition',
      'changed:files',
    ]);
  });

  it('値が読めない・記録がないものはunknown（changedにしない）', () => {
    expect(report('', 'sha256:b', '', 'h2')).toEqual([
      'unknown:image',
      'unknown:definition',
      'unknown:files',
    ]);
  });
});

describe('timeshift_summary', () => {
  const sample = (flags: boolean[]) =>
    JSON.stringify(
      flags.map((recording, i) => ({ name: `r${i}`, numRecords: 3, recording })),
      null,
      2,
    );

  it('録画中の数と局の数を返す', () => {
    expect(lib('timeshift_summary', {}, sample([true, true])).stdout.trim()).toBe('2 2');
    expect(lib('timeshift_summary', {}, sample([true, false])).stdout.trim()).toBe('1 2');
  });
  it('空の配列は0 0', () => {
    expect(lib('timeshift_summary', {}, '[]').stdout.trim()).toBe('0 0');
  });
});

describe('merge_json_arrays（チューナー別のmirakcごとの /api/timeshift をまとめる）', () => {
  it('配列を1つにまとめ、空の配列と空の応答はスキップする。整形された応答もまとめる', () => {
    const out = lib(
      `merge_json_arrays '[{"name":"a"}]' '[]' '' '${JSON.stringify([{ name: 'b' }, { name: 'c' }], null, 2)}'`,
      {},
    ).stdout.trim();
    expect((JSON.parse(out) as { name: string }[]).map((r) => r.name)).toEqual(['a', 'b', 'c']);
    expect(lib('merge_json_arrays', {}).stdout.trim()).toBe('[]');
    // まとめた結果は、そのまま録画中の数を数えられる
    expect(
      lib(
        'timeshift_summary',
        {},
        lib(
          `merge_json_arrays '[{"numRecords":1,"recording":true}]' '[{"numRecords":1,"recording":false}]'`,
          {},
        ).stdout,
      ).stdout.trim(),
    ).toBe('1 2');
  });
});

describe('break_summary_valid', () => {
  const valid = (line: string) => lib(`break_summary_valid '${line}'`, {}).status === 0;

  it('3つの整数なら正しい形', () => {
    expect(valid('1 2 1')).toBe(true);
    expect(valid('10 12 0')).toBe(true);
  });
  it('空、数でないもの、数の不足しているものは正しくない', () => {
    expect(valid('')).toBe(false);
    expect(valid('1 2')).toBe(false);
    expect(valid('1 2 x')).toBe(false);
    expect(valid('1 2 3 4')).toBe(false);
    expect(valid('1  2 3')).toBe(false);
    expect(valid(' 1 2 3')).toBe(false);
  });
});

describe('profiles_include', () => {
  it('環境変数のCOMPOSE_PROFILESを見る', () => {
    expect(
      lib('profiles_include recording /none', { COMPOSE_PROFILES: 'managed-b,recording' }).status,
    ).toBe(0);
    expect(lib('profiles_include recording /none', { COMPOSE_PROFILES: 'managed-b' }).status).toBe(
      1,
    );
    expect(lib('profiles_include recording /none', { COMPOSE_PROFILES: '*' }).status).toBe(0);
  });
  it('環境変数がなければ .envを見る', () => {
    const env = join(root, '.env');
    writeFileSync(env, 'POSTGRES_PASSWORD=x\nCOMPOSE_PROFILES=managed-b,recording\n');
    expect(lib(`profiles_include recording "${env}"`).status).toBe(0);
    writeFileSync(env, 'COMPOSE_PROFILES=managed-b\n');
    expect(lib(`profiles_include recording "${env}"`).status).toBe(1);
    writeFileSync(env, 'POSTGRES_PASSWORD=x\n');
    expect(lib(`profiles_include recording "${env}"`).status).toBe(1);
  });
});

describe('ensure_resource_limits（マシンの大きさから決定する、メモリとCPUの上限）', () => {
  const ensure = (before: string, memKb: number | null, cpus = 4) => {
    const env = join(root, '.env');
    const mem = join(root, 'meminfo');
    writeFileSync(env, before);
    writeFileSync(mem, memKb === null ? '' : `MemTotal:        ${memKb} kB\n`);
    writeFileSync(join(root, 'nproc'), `#!/bin/sh\necho ${cpus}\n`);
    chmodSync(join(root, 'nproc'), 0o755);
    const r = lib(`ensure_resource_limits "${env}"`, {
      INSTALL_MEMINFO: mem,
      PATH: `${root}:${process.env.PATH ?? ''}`,
    });
    expect(r.status).toBe(0);
    const text = readFileSync(env, 'utf8');
    return Object.fromEntries(
      [...text.matchAll(/^(\w+)=(.*)$/gm)].map((m) => [m[1] ?? '', m[2] ?? '']),
    ) as Record<string, string>;
  };

  it('メモリとCPUの大きさに合わせる（小さいマシンと大きいマシン）', () => {
    expect(ensure('COMPOSE_PROFILES=asr\n', 4_000_000, 1)).toEqual({
      COMPOSE_PROFILES: 'asr',
      MIRUNE_WORKER_MEMORY: '2343m',
      MIRUNE_WEB_MEMORY: '1024m',
      MIRUNE_ASR_MEMORY: '1953m',
      MIRUNE_ASR_CPUS: '1',
    });
    expect(ensure('COMPOSE_PROFILES=managed-b,asr\n', 64_000_000, 32)).toEqual({
      COMPOSE_PROFILES: 'managed-b,asr',
      MIRUNE_WORKER_MEMORY: '37500m',
      MIRUNE_WEB_MEMORY: '4096m',
      MIRUNE_ASR_MEMORY: '8192m',
      MIRUNE_ASR_CPUS: '16',
    });
  });

  it('すでにある値（利用者が変更した値、上限なしの0）は変えない。メモリの大きさが分からなければ書かない', () => {
    expect(ensure('MIRUNE_WORKER_MEMORY=0\nMIRUNE_ASR_CPUS=3\n', 8_000_000)).toMatchObject({
      MIRUNE_WORKER_MEMORY: '0',
      MIRUNE_ASR_CPUS: '3',
      MIRUNE_WEB_MEMORY: '1562m',
    });
    expect(ensure('', null)).toEqual({});
  });

  it('音声の文字起こしを使わなければ、その分は書かない', () => {
    expect(ensure('COMPOSE_PROFILES=managed-b\n', 8_000_000)).toEqual({
      COMPOSE_PROFILES: 'managed-b',
      MIRUNE_WORKER_MEMORY: '4687m',
      MIRUNE_WEB_MEMORY: '1562m',
    });
  });
});

describe('service_will_recreate（workerが作り直されるか。Composeの基準と同じ）', () => {
  const will = (a: string, b: string, c: string, d: string) =>
    lib(`service_will_recreate "${a}" "${b}" "${c}" "${d}"`).status;

  it('イメージIDも定義のハッシュも同じなら、作り直されない（1）', () => {
    expect(will('sha256:a', 'sha256:a', 'h1', 'h1')).toBe(1);
  });
  it('イメージIDが違えば作り直される（0）', () => {
    expect(will('sha256:a', 'sha256:b', 'h1', 'h1')).toBe(0);
  });
  it('定義のハッシュが違えば作り直される（0）', () => {
    expect(will('sha256:a', 'sha256:a', 'h1', 'h2')).toBe(0);
  });
  it('片方が違えば、もう片方が確認できなくても作り直される（0）', () => {
    expect(will('sha256:a', 'sha256:b', '', 'h2')).toBe(0);
    expect(will('', 'sha256:b', 'h1', 'h2')).toBe(0);
  });
  it('違いが見つからず、確認できない項目があれば、言い切れない（2）', () => {
    expect(will('', 'sha256:a', 'h1', 'h1')).toBe(2);
    expect(will('sha256:a', 'sha256:a', 'h1', '')).toBe(2);
    expect(will('', '', '', '')).toBe(2);
  });
});

describe('更新の印（update_mark_text / write_update_mark）', () => {
  it('mirakcのentrypointが置くrestart-*.resultと同じ形で、理由はupdate', () => {
    const r = lib('update_mark_text 1790000000');
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(
      'reason=update\nexit=\nuptime=\nat=1790000000\ninconsistent=0\nmessage=更新のコマンドで全録を再作成した\n',
    );
    expect(lib('update_mark_name 1790000000').stdout).toBe('restart-1790000000-update.result');
  });

  it('状態ディレクトリに置く。ディレクトリがなければ失敗する', () => {
    mkdirSync(state, { recursive: true });
    expect(lib(`write_update_mark "${state}" 1790000000`).status).toBe(0);
    expect(readFileSync(join(state, 'restart-1790000000-update.result'), 'utf8')).toContain(
      'reason=update',
    );
    expect(readdirSync(state).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    expect(lib(`write_update_mark "${join(root, 'none')}" 1790000000`).status).not.toBe(0);
  });
});

describe('config_service_image（compose configからサービス自身のimage）', () => {
  // compose config workerは、頼っているdb-migrate（webのイメージ）を先に出す。先頭のimage:を取ると取り違える
  const config = [
    'name: mirune',
    'services:',
    '  db-migrate:',
    '    image: mirune-web:dev',
    '  worker:',
    '    build:',
    '      context: ..',
    '    image: mirune-worker:nvidia',
    '  postgres:',
    '    image: postgres:16',
    '',
  ].join('\n');
  it('指したサービスのimageを出す', () => {
    expect(lib('config_service_image worker', {}, config).stdout.trim()).toBe(
      'mirune-worker:nvidia',
    );
    expect(lib('config_service_image db-migrate', {}, config).stdout.trim()).toBe('mirune-web:dev');
  });
  it('サービスがなければ何も出さない', () => {
    expect(lib('config_service_image asr', {}, config).stdout).toBe('');
  });
});

describe('app_version（表示用のバージョン。docs/design/release-update.md §3.1）', () => {
  let repo: string;
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-C', repo, ...args], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      },
    });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.trim();
  };
  const version = () => lib(`app_version "${repo}"`).stdout.trim();
  const commit = (message: string) => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
  };

  beforeEach(() => {
    repo = join(root, 'repo');
    mkdirSync(join(repo, 'deploy'), { recursive: true });
    writeFileSync(join(repo, 'package.json'), '{\n  "name": "x",\n  "version": "0.12.0"\n}\n');
  });

  it('gitの木でなければ<版>-dev', () => {
    expect(version()).toBe('0.12.0-dev');
  });

  it('成果物の木（deploy/RELEASE）は、その版', () => {
    writeFileSync(join(repo, 'deploy', 'RELEASE'), 'version=0.12.1\nprovider=github\n');
    expect(version()).toBe('0.12.1');
  });

  it('package.jsonの版を読めなければ失敗する', () => {
    rmSync(join(repo, 'package.json'));
    expect(lib(`app_version "${repo}"`).status).not.toBe(0);
  });

  it('タグの上なら版、タグのあとのコミットは-dev+コミット、変更があれば.dirty', () => {
    git('init', '-q');
    commit('one');
    expect(version()).toBe(`0.12.0-dev+${git('rev-parse', '--short', 'HEAD')}`);
    git('tag', '-a', 'v0.12.0', '-m', 'v0.12.0');
    expect(version()).toBe('0.12.0');
    // 追跡していないファイル（.envなど）は変更に数えない
    writeFileSync(join(repo, 'deploy', '.env'), 'A=1\n');
    expect(version()).toBe('0.12.0');
    writeFileSync(join(repo, 'package.json'), '{\n  "version": "0.12.0"\n}\n');
    expect(version()).toBe(`0.12.0-dev+${git('rev-parse', '--short', 'HEAD')}.dirty`);
    commit('two');
    expect(version()).toBe(`0.12.0-dev+${git('rev-parse', '--short', 'HEAD')}`);
  });

  it('開発の形は、イメージの入力を変えたコミットだけで変わる（文書や試験だけでは変わらない）', () => {
    const put = (path: string, text: string) => {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    };
    git('init', '-q');
    put('apps/web/src/a.ts', '1');
    put('docs/a.md', '1');
    commit('one');
    const first = version();
    put('docs/a.md', '2');
    // コミットしていない文書の変更は.dirtyにしない
    expect(version()).toBe(first);
    put('apps/web/src/a.test.ts', '1');
    commit('docs and test');
    expect(version()).toBe(first);
    put('apps/worker/src/a.ts', '1');
    commit('worker');
    expect(version()).toBe(`0.12.0-dev+${git('rev-parse', '--short', 'HEAD')}`);
    expect(version()).not.toBe(first);
    const second = version();
    put('apps/web/src/a.ts', '2');
    expect(version()).toBe(`${second}.dirty`);
    commit('web');
    expect(version()).toBe(`0.12.0-dev+${git('rev-parse', '--short', 'HEAD')}`);
  });

  it('webとworkerの入力の指紋は、バージョンが変わると変わる', () => {
    for (const f of [
      '.dockerignore',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'tsconfig.base.json',
      'apps/web/package.json',
      'apps/worker/package.json',
      'packages/shared/a',
      'deploy/vendor/a',
      'deploy/web/a',
      'deploy/worker/a',
      'deploy/windows/a',
      'deploy/mirakc/a',
      'deploy/tuner-pc/a',
      'deploy/update/lib.sh',
      'LICENSE',
      'THIRD_PARTY.md',
      'THIRD_PARTY_LICENSES.txt',
    ]) {
      mkdirSync(dirname(join(repo, f)), { recursive: true });
      writeFileSync(join(repo, f), 'x');
    }
    const hashes = () =>
      lib(`web_build_hash "${repo}"; worker_build_hash "${repo}"`).stdout.trim().split('\n');
    const before = hashes();
    writeFileSync(join(repo, 'deploy', 'RELEASE'), 'version=0.12.1\n');
    const after = hashes();
    expect(after[0]).not.toBe(before[0]);
    expect(after[1]).not.toBe(before[1]);
  });
});

describe('guard_build_hash（guardのイメージの入力の指紋）', () => {
  it('更新の作業のスクリプト（update-task.sh・update-run.sh）を入力に含める', () => {
    const repo = join(root, 'guard-repo');
    for (const f of [
      'deploy/storage/guard.sh',
      'deploy/storage/update-task.sh',
      'deploy/storage/update-run.sh',
      'deploy/lib/disks.sh',
    ]) {
      mkdirSync(dirname(join(repo, f)), { recursive: true });
      writeFileSync(join(repo, f), 'x');
    }
    const hash = () => lib(`guard_build_hash "${repo}"`).stdout.trim();
    const before = hash();
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    writeFileSync(join(repo, 'deploy', 'storage', 'update-task.sh'), 'y');
    const afterTask = hash();
    expect(afterTask).not.toBe(before);
    writeFileSync(join(repo, 'deploy', 'storage', 'update-run.sh'), 'y');
    expect(hash()).not.toBe(afterTask);
  });
});

describe('env_version_conflict（.envのMIRUNE_VERSION）', () => {
  const check = (text: string) => {
    const env = join(root, '.env');
    writeFileSync(env, text);
    return lib(`env_version_conflict "${env}"`).status;
  };
  it('MIRUNE_VERSIONがあり、前置きが空なら成功（中止する）', () => {
    expect(check('MIRUNE_VERSION=v1\n')).toBe(0);
    expect(check('MIRUNE_VERSION=v1\nMIRUNE_IMAGE_PREFIX=\n')).toBe(0);
  });
  it('行がないか、前置きがあれば何もしない', () => {
    expect(check('# MIRUNE_VERSION=v1\nA=1\n')).toBe(1);
    expect(check('MIRUNE_VERSION=v1\nMIRUNE_IMAGE_PREFIX=registry.example/\n')).toBe(1);
  });
});

describe('復元のためのイメージの控え（docs/design/release-update.md §8.3）', () => {
  it('prev_image_tag：composeのタグに重ならない控えのタグを作る。mirakcと形の違う参照は扱わない', () => {
    const tag = (t: string) => lib(`prev_image_tag "${t}"`).stdout.trim();
    expect(tag('mirune-web:dev')).toBe('mirune-web:prev-dev');
    expect(tag('mirune-worker:nvidia')).toBe('mirune-worker:prev-nvidia');
    expect(tag('registry.example.invalid/x/mirune-guard:0.12.4')).toBe(
      'registry.example.invalid/x/mirune-guard:prev-0.12.4',
    );
    expect(tag('mirune-mirakc:dev')).toBe('');
    expect(tag('registry.example.invalid:5000/mirune-web')).toBe('');
    expect(tag('mirune-web:prev-dev')).toBe('');
    expect(tag('mirune web:dev')).toBe('');
  });

  /** 差し替えのdocker：呼び出しをFAKE_LOGに残し、MISSINGのIDはimage inspectで見つからない */
  const withDocker = () => {
    const bin = join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, 'docker'),
      '#!/bin/sh\necho "docker $*" >> "$FAKE_LOG"\nfor a; do ref=$a; done\n' +
        'if [ "$1 $2" = "image inspect" ] && printf "%s\\n" "$MISSING" | grep -qxF "$ref"; then exit 1; fi\nexit 0\n',
    );
    chmodSync(join(bin, 'docker'), 0o755);
    const rec = join(root, 'record');
    writeFileSync(
      rec,
      [
        'version=0.12.3',
        'image=mirune-web:dev sha256:aaa',
        'image=mirune-guard:dev sha256:eee',
        'image=mirune-mirakc:dev sha256:ccc',
        'container=db-migrate sha256:ddd',
        '',
      ].join('\n'),
    );
    const env = (missing = '') => ({
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      FAKE_LOG: join(root, 'docker.log'),
      MISSING: missing,
    });
    const log = () =>
      readFileSync(join(root, 'docker.log'), 'utf8')
        .split('\n')
        .filter((l) => l.startsWith('docker tag'));
    return { rec, env, log };
  };

  it('tag_record_images：記録のイメージ（mirakcを除く）に控えのタグを付け、残っていないものは飛ばす', () => {
    const { rec, env, log } = withDocker();
    expect(lib(`tag_record_images "${rec}"`, env('sha256:eee')).status).toBe(0);
    expect(log()).toEqual(['docker tag sha256:aaa mirune-web:prev-dev']);
  });

  it('record_image_ids：image= の行のIDのみを出す（container= は含めない）', () => {
    const { rec, env } = withDocker();
    expect(lib(`record_image_ids "${rec}"`, env()).stdout).toBe(
      'sha256:aaa\nsha256:ccc\nsha256:eee\n',
    );
  });

  it('record_missing_image：残っていない最初のイメージのタグを出す。mirakcは数えない', () => {
    const { rec, env } = withDocker();
    expect(lib(`record_missing_image "${rec}"`, env()).stdout).toBe('');
    expect(lib(`record_missing_image "${rec}"`, env('sha256:ccc')).stdout).toBe('');
    expect(lib(`record_missing_image "${rec}"`, env('sha256:eee')).stdout).toBe(
      'mirune-guard:dev\n',
    );
  });
});
