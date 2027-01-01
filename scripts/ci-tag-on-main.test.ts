import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/*
 * タグのコミットがmainに入っていて、mainのCIが通っていることの確認（ci-tag-on-main.sh）。
 * 一時の木に本物のgitでoriginを作り、パイプラインのAPIはcurlの作り物で返す。
 */

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'ci-tag-on-main.sh');

let dir: string;
let work: string;
let bin: string;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function commit(message: string): string {
  writeFileSync(join(work, 'file.txt'), message);
  git(work, 'add', 'file.txt');
  git(work, 'commit', '-q', '-m', message);
  return git(work, 'rev-parse', 'HEAD');
}

/** curlの作り物。--outputのファイルにbodyを書き、--write-outの代わりにcodeを出す */
function fakeCurl(code: string, body: string): void {
  const sh = `#!/bin/sh
out=
while [ $# -gt 0 ]; do
  case "$1" in --output) out=$2; shift ;; esac
  shift
done
printf '%s' '${body}' > "$out"
printf '%s' '${code}'
`;
  writeFileSync(join(bin, 'curl'), sh);
  chmodSync(join(bin, 'curl'), 0o755);
}

function run(sha: string, api = true) {
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    HOME: dir,
    CI_COMMIT_SHA: sha,
    CI_DEFAULT_BRANCH: 'main',
  };
  if (api) {
    env.CI_API_V4_URL = 'https://gitlab.example/api/v4';
    env.CI_PROJECT_ID = '1';
    env.CI_JOB_TOKEN = 'token';
  }
  return spawnSync('sh', [script], { cwd: work, encoding: 'utf8', env });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ci-tag-on-main-'));
  const origin = join(dir, 'origin.git');
  work = join(dir, 'work');
  bin = join(dir, 'bin');
  spawnSync('mkdir', ['-p', bin]);
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'init', '-q', '-b', 'main', work);
  git(work, 'config', 'user.email', 'ci@example.invalid');
  git(work, 'config', 'user.name', 'ci');
  git(work, 'remote', 'add', 'origin', origin);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('ci-tag-on-main.sh', () => {
  it('mainに入っていて、mainのCIが通っていれば通る', () => {
    const sha = commit('一つめ');
    commit('二つめ');
    git(work, 'push', '-q', 'origin', 'main');
    fakeCurl('200', '[{"id":1,"status":"success"}]');
    const r = run(sha);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('このコミットで通っています');
  });

  it('mainに入っていないコミットは落とす', () => {
    commit('一つめ');
    git(work, 'push', '-q', 'origin', 'main');
    git(work, 'checkout', '-q', '-b', 'topic');
    const sha = commit('mainにない');
    fakeCurl('200', '[{"id":1,"status":"success"}]');
    const r = run(sha);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('main に入っていません');
  });

  it('mainのCIが通っていなければ落とす', () => {
    const sha = commit('一つめ');
    git(work, 'push', '-q', 'origin', 'main');
    fakeCurl('200', '[]');
    const r = run(sha);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('通っていません');
  });

  it('ジョブのトークンでAPIを読めないときは、mainに入っていることのみで通す', () => {
    const sha = commit('一つめ');
    git(work, 'push', '-q', 'origin', 'main');
    fakeCurl('403', '{"message":"403 Forbidden"}');
    const r = run(sha);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('HTTP 403');
  });

  it('APIの応答が想定外なら落とす', () => {
    const sha = commit('一つめ');
    git(work, 'push', '-q', 'origin', 'main');
    fakeCurl('500', 'error');
    const r = run(sha);
    expect(r.status).toBe(1);
  });

  it('APIの情報がなければ、mainに入っていることのみを確かめる', () => {
    const sha = commit('一つめ');
    git(work, 'push', '-q', 'origin', 'main');
    const r = run(sha, false);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('確かめません');
  });
});
