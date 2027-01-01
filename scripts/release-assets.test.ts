import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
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
 * リリースの成果物の作成（release-assets.sh、release-notes.mjs）。一時のgitの木にタグを打ち、本物のgitで作る。
 */

const here = dirname(fileURLToPath(import.meta.url));
const assetsSh = join(here, 'release-assets.sh');
const notesMjs = join(here, 'release-notes.mjs');
const libSh = join(here, '..', 'deploy', 'update', 'lib.sh');

const CHANGELOG = `# 変更の記録

## v1.2.30（2027-02-01）

別のバージョン。

## v1.2.3（2027-01-01）

説明の文。"引用符"と\\円記号。

### 新機能

- 機能

### 更新時の注意事項

- 注意の1
- 注意の2

### 既知の問題

- 問題

## v1.2.2（2026-12-01）

前のバージョン。
`;

const GITLAB = { CI_SERVER_URL: 'https://gitlab.example.test', CI_PROJECT_PATH: 'group/app' };
const GITHUB = { GITHUB_REPOSITORY: 'owner/app' };

let root: string;
let repo: string;
let out: string;

/**
 * 環境を固定してコマンドを実行する。
 *
 * @param command コマンド
 * @param args 引数
 * @param env 追加する環境変数
 * @returns 終了コードと出力
 */
function run(command: string, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(command, args, {
    cwd: repo,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: root,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.test',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.test',
      ...env,
    },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const git = (...args: string[]) => {
  const r = run('git', args);
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout;
};

const put = (path: string, content: string) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
};

const commitAndTag = (tag: string) => {
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '-m', 'release');
  git('tag', '-a', '-m', tag, tag);
};

const assets = (env: Record<string, string> = GITLAB, args: string[] = ['v1.2.3']) =>
  run('sh', [assetsSh, '--out', out, ...args], env);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mirune-release-'));
  repo = join(root, 'repo');
  out = join(root, 'out');
  mkdirSync(repo);
  git('init', '-q');
  put('package.json', '{ "version": "1.2.3" }\n');
  put('CHANGELOG.md', CHANGELOG);
  put('scripts/release.config.json', '{ "minUpdateFrom": "1.0.0" }\n');
  mkdirSync(join(repo, 'deploy', 'update'), { recursive: true });
  copyFileSync(libSh, join(repo, 'deploy', 'update', 'lib.sh'));
  put('deploy/mirakc/Dockerfile', 'FROM mirakc\n');
  put('deploy/tuner-pc/compose.yml', 'services: {}\n');
  put('deploy/windows/uninstall.ps1', 'exit 0\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('release-assets.sh', () => {
  it('4つの成果物を作り、SHA256SUMSが合う', () => {
    commitAndTag('v1.2.3');
    const r = assets();
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(readdirSync(out).sort()).toEqual([
      'SHA256SUMS',
      'mirune-1.2.3.tar.gz',
      'mirune-1.2.3.zip',
      'release.json',
    ]);
    const sums = readFileSync(join(out, 'SHA256SUMS'), 'utf8').trim().split('\n');
    expect(sums).toHaveLength(3);
    for (const line of sums) {
      const [hash, file] = line.split('  ');
      const actual = createHash('sha256').update(readFileSync(join(out, file ?? '')));
      expect(hash).toBe(actual.digest('hex'));
    }
  });

  it('tar.gzとzipは同じ中身で、タグの木にdeploy/RELEASEを足したもの', () => {
    commitAndTag('v1.2.3');
    put('untracked.txt', 'タグのあとのファイル\n');
    put('deploy/mirakc/Dockerfile', 'FROM changed\n');
    expect(assets().status).toBe(0);

    const list = (command: string, args: string[]) =>
      run(command, args)
        .stdout.split('\n')
        .filter((l) => l !== '' && !l.endsWith('/'))
        .sort();
    const tar = list('tar', ['-tzf', join(out, 'mirune-1.2.3.tar.gz')]);
    expect(tar).toContain('mirune-1.2.3/deploy/RELEASE');
    expect(tar).toContain('mirune-1.2.3/package.json');
    expect(tar).not.toContain('mirune-1.2.3/untracked.txt');
    expect(list('unzip', ['-Z1', join(out, 'mirune-1.2.3.zip')])).toEqual(tar);

    mkdirSync(join(root, 'x'));
    run('tar', ['-xzf', join(out, 'mirune-1.2.3.tar.gz'), '-C', join(root, 'x')]);
    const dockerfile = join(root, 'x', 'mirune-1.2.3', 'deploy', 'mirakc', 'Dockerfile');
    expect(readFileSync(dockerfile, 'utf8')).toBe('FROM mirakc\n');
  });

  const releaseFile = () =>
    run('tar', ['-xzOf', join(out, 'mirune-1.2.3.tar.gz'), 'mirune-1.2.3/deploy/RELEASE']).stdout;

  it('GitLabの置き場の名前は、環境変数から入る', () => {
    commitAndTag('v1.2.3');
    expect(assets(GITLAB).status).toBe(0);
    expect(releaseFile()).toBe(
      'version=1.2.3\nprovider=gitlab\nrepo=group/app\nbase_url=https://gitlab.example.test\n',
    );
  });

  it('GitHubの置き場の名前は、環境変数から入り、base_urlは空', () => {
    commitAndTag('v1.2.3');
    expect(assets(GITHUB).status).toBe(0);
    expect(releaseFile()).toBe('version=1.2.3\nprovider=github\nrepo=owner/app\nbase_url=\n');
  });

  it('置き場の環境変数がなければ失敗する', () => {
    commitAndTag('v1.2.3');
    expect(assets({}).status).toBe(1);
    expect(existsSync(out)).toBe(false);
  });

  it('release.json：指紋はlib.shと同じで、更新の前の事項はCHANGELOGの節から取る', () => {
    commitAndTag('v1.2.3');
    expect(assets().status).toBe(0);
    const manifest = JSON.parse(readFileSync(join(out, 'release.json'), 'utf8')) as {
      hashes: Record<string, string>;
    };
    const lib = (script: string) => run('sh', ['-c', `. "${libSh}"; ${script}`]).stdout.trim();
    expect(manifest).toEqual({
      version: '1.2.3',
      tag: 'v1.2.3',
      minUpdateFrom: '1.0.0',
      hashes: {
        mirakc: lib('mirakc_build_hash deploy/mirakc'),
        tunerPc: lib('paths_fingerprint . deploy/mirakc deploy/tuner-pc'),
        windowsHost: lib('paths_fingerprint . deploy/windows'),
      },
      beforeUpdate: '- 注意の1\n- 注意の2',
    });
    expect(manifest.hashes.mirakc).toMatch(/^[0-9a-f]{64}$/);
  });

  it('--dry-runは何も残さない', () => {
    commitAndTag('v1.2.3');
    const r = assets(GITLAB, ['--dry-run', 'v1.2.3']);
    expect(r.status).toBe(0);
    expect(existsSync(out)).toBe(false);
  });

  it('タグとpackage.jsonのversionが違えば失敗する', () => {
    commitAndTag('v1.2.2');
    const r = assets(GITLAB, ['v1.2.2']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('一致しません');
  });

  it('CHANGELOGに節がなければ失敗する', () => {
    put('package.json', '{ "version": "1.2.4" }\n');
    commitAndTag('v1.2.4');
    const r = assets(GITLAB, ['v1.2.4']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('## v1.2.4');
  });

  it('タグの形が違う、またはタグがなければ失敗する', () => {
    commitAndTag('v1.2.3');
    expect(assets(GITLAB, ['1.2.3']).status).toBe(1);
    expect(assets(GITLAB, ['v1.2.3-rc1']).status).toBe(1);
    expect(assets(GITLAB, ['v9.9.9']).stderr).toContain('タグがありません');
  });
});

describe('release-notes.mjs', () => {
  const notes = (...args: string[]) => run('node', [notesMjs, ...args]);

  it('そのバージョンの節だけを切り出す', () => {
    const r = notes('v1.2.3');
    expect(r.status).toBe(0);
    expect(r.stdout.startsWith('説明の文。')).toBe(true);
    expect(r.stdout).toContain('### 既知の問題');
    expect(r.stdout).not.toContain('別のバージョン');
    expect(r.stdout).not.toContain('前のバージョン');
  });

  it('「更新の前に」の小見出しがあれば、それを使う', () => {
    put(
      'CHANGELOG.md',
      '## v2.0.0\n\n### 更新の前に\n\n先に読む。\n\n### 更新時の注意事項\n\n他\n',
    );
    expect(notes('--before-update', '2.0.0').stdout).toBe('先に読む。\n');
  });

  it('更新の前の事項がなければ空', () => {
    expect(notes('--before-update', '1.2.2').stdout).toBe('\n');
  });

  it('節がなければ失敗する', () => {
    expect(notes('1.2').status).toBe(1);
  });
});
