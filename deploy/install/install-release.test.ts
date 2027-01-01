import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  envOf,
  envValue,
  repoRoot,
  standard,
  standardSets,
  testShell,
  type Machine,
} from './harness';

/*
 * 新しいバージョンの取得元（RELEASE_SOURCE。docs/design/release-update.md §5.2）：originのURLからの推定と、.envへの書き込み。
 * 例のURLは実在しないもの。
 */

/** lib.shの関数で、URLから「provider|repo|base_url」を作る。推定できなければnull */
function infer(url: string): string | null {
  const r = spawnSync(
    testShell(),
    [
      '-c',
      `. '${join(repoRoot, 'deploy', 'install', 'lib.sh')}'
release_source_of_url "$1" && printf '%s|%s|%s' "$REL_PROVIDER" "$REL_REPO" "$REL_BASE_URL"`,
      'sh',
      url,
    ],
    { encoding: 'utf8' },
  );
  return r.status === 0 ? r.stdout : null;
}

describe('originのURLからの推定', () => {
  it.each([
    ['https://github.com/owner/mirune.git', 'github|owner/mirune|'],
    ['git@github.com:owner/mirune.git', 'github|owner/mirune|'],
    ['ssh://git@ssh.github.com:443/owner/mirune', 'github|owner/mirune|'],
    [
      'https://user:secret-token@gitlab.example.com/group/sub/mirune.git',
      'gitlab|group/sub/mirune|https://gitlab.example.com',
    ],
    [
      'https://gitlab.example.com:8443/group/mirune/',
      'gitlab|group/mirune|https://gitlab.example.com:8443',
    ],
    [
      'ssh://git@gitlab.example.com:2222/group/mirune.git',
      'gitlab|group/mirune|https://gitlab.example.com',
    ],
    ['git@gitlab.example.com:group/mirune.git', 'gitlab|group/mirune|https://gitlab.example.com'],
  ])('%s', (url, expected) => {
    expect(infer(url)).toBe(expected);
  });

  it.each([
    'http://gitlab.example.com/group/mirune.git',
    'git://gitlab.example.com/group/mirune.git',
    '/srv/mirune.git',
    'https://github.com/owner',
    'https://github.com/a/b/c',
    'https://gitlab.example.com/group/../mirune',
    'https://gitlab.example.com/group/mirune?x=1',
  ])('推定しない：%s', (url) => {
    expect(infer(url)).toBeNull();
  });
});

describe('インストーラー', () => {
  let m: Machine;
  afterEach(() => {
    m.cleanup();
  });

  const run = (extra: string[] = []) => m.run(['--yes', ...standardSets(m), ...extra]);

  it('リリースの成果物の目録（deploy/RELEASE）を.envに転記し、指定があれば上書きしない', () => {
    m = standard();
    writeFileSync(
      join(m.deploy, 'RELEASE'),
      'version=0.12.0\nprovider=gitlab\nrepo=group/mirune\nbase_url=https://gitlab.example.com\n',
    );
    expect(run().status).toBe(0);
    expect(envValue(m, 'MIRUNE_RELEASE_PROVIDER')).toBe('gitlab');
    expect(envValue(m, 'MIRUNE_RELEASE_REPO')).toBe('group/mirune');
    expect(envValue(m, 'MIRUNE_RELEASE_BASE_URL')).toBe('https://gitlab.example.com');
    expect(envOf(m)).not.toContain('MIRUNE_RELEASE_TOKEN');

    writeFileSync(join(m.deploy, 'RELEASE'), 'provider=github\nrepo=owner/mirune\nbase_url=\n');
    expect(run().status).toBe(0);
    expect(envValue(m, 'MIRUNE_RELEASE_PROVIDER')).toBe('gitlab');
    expect(run(['--set', 'RELEASE_SOURCE=yes']).status).toBe(0);
    expect(envValue(m, 'MIRUNE_RELEASE_PROVIDER')).toBe('github');
    expect(envValue(m, 'MIRUNE_RELEASE_BASE_URL')).toBeUndefined();
    expect(run(['--set', 'RELEASE_SOURCE=no']).status).toBe(0);
    expect(envValue(m, 'MIRUNE_RELEASE_PROVIDER')).toBe('none');
  });

  it('取得元が分からなければ、何も書かない', () => {
    m = standard();
    expect(run().status).toBe(0);
    expect(envOf(m)).not.toContain('MIRUNE_RELEASE_');
  });

  it('gitのoriginからの推定は、確認せずには書かない（--yes）。指定すれば書き、トークンは残さない', () => {
    m = standard();
    mkdirSync(join(m.repo, '.git'));
    writeFileSync(
      join(m.bin, 'git'),
      `#!/bin/sh
case "$*" in
  *"config --get remote.origin.url"*) echo 'https://user:secret-token@gitlab.example.com/group/mirune.git' ;;
  *) echo test-abc1234 ;;
esac
`,
    );
    chmodSync(join(m.bin, 'git'), 0o755);
    expect(run().status).toBe(0);
    expect(envOf(m)).not.toContain('MIRUNE_RELEASE_');
    const r = run(['--set', 'RELEASE_SOURCE=yes']);
    expect(r.status).toBe(0);
    expect(envValue(m, 'MIRUNE_RELEASE_PROVIDER')).toBe('gitlab');
    expect(envValue(m, 'MIRUNE_RELEASE_REPO')).toBe('group/mirune');
    expect(envValue(m, 'MIRUNE_RELEASE_BASE_URL')).toBe('https://gitlab.example.com');
    expect(envOf(m) + r.out).not.toContain('secret-token');
  });
});
