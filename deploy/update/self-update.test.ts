import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/*
 * 更新の取得と置き換えのコマンド（self-update.sh。docs/design/release-update.md §6.1）。
 * リリースの置き場は作り物のcurl（URLを fake/www/ の下のファイルに対応させる）で、新しい木のupdate.shも作り物
 * （呼ばれた引数を残し、update-rcの終了コードで終わる）。gitとtarは本物を使う。
 */

const here = dirname(fileURLToPath(import.meta.url));
const selfUpdateSh = join(here, 'self-update.sh');

const FAKE_CURL = `#!/bin/sh
out=''
while [ "$#" -gt 0 ]; do
  case "$1" in -o) out=$2; shift 2 ;; *) shift ;; esac
done
echo "$*" >/dev/null
cfg=$(cat)
url=$(printf '%s\\n' "$cfg" | sed -n 's/^url = "\\(.*\\)"$/\\1/p')
printf '%s\\n' "$cfg" | sed -n 's/^header = "\\(.*\\)"$/\\1/p' | while IFS= read -r h; do echo "$url $h" >> "$FAKE/curl-headers.log"; done
echo "$url" >> "$FAKE/curl.log"
f="$FAKE/www/\${url#https://}"
[ -f "$f" ] || exit 22
cp "$f" "$out"
`;

// Miruneの画面（web）の応答の確認に使うdocker。web-downがあればwebのコンテナは動作していない。
// web-healthがあれば、その内容をヘルスチェックの状態として返す（既定はhealthy）
const FAKE_DOCKER = `#!/bin/sh
echo "docker $*" >> "$FAKE/docker.log"
case "$1" in
  ps) [ -f "$FAKE/web-down" ] || echo web1 ;;
  inspect) if [ -f "$FAKE/web-health" ]; then cat "$FAKE/web-health"; else echo healthy; fi ;;
  # docker image inspect ... <ID>。missing-imagesにあるIDは残っていない
  image)
    for a; do ref=$a; done
    if [ "$2" = inspect ] && [ -f "$FAKE/missing-images" ] && grep -qxF "$ref" "$FAKE/missing-images"; then exit 1; fi ;;
esac
exit 0
`;

// curlの引数そのもの（トークンが引数に出ないことを確かめる）
const FAKE_CURL_ARGV = `#!/bin/sh
echo "$*" >> "$FAKE/curl-argv.log"
exec "$FAKE/curl-impl" "$@"
`;

// 新しい木（と今の木）のupdate.sh。$1の印で、どちらの木のものが呼ばれたかを分ける
const fakeUpdateSh = (mark: string) => `#!/bin/sh
F=$FAKE
echo "${mark}\${*:+ $*} parent=\${MIRUNE_UPDATE_PARENT-} tree=\${UPDATE_PLAN_TREE-} hash=\${UPDATE_PLAN_MIRAKC_HASH-}" >> "$F/update-calls.log"
case " $* " in
  # 本物のupdate.shと同じく、標準出力をfd 8へ移してからJSONを書き、ほかの表示は標準エラーへ出す
  *" --plan "*) exec 8>&1 1>&2; echo '見込みの作成'; echo '{"recording":{"state":"none"}}' >&8; exit 0 ;;
  # 復元（--rollback）は rollback-rc の終了コードで終わる。呼ばれた時点のソースの版も残す
  *" --rollback "*)
    echo "source=$(sed -n 's/.*"version": "\\(.*\\)".*/\\1/p' "$DEPLOY_DIR/../package.json" 2>/dev/null)" >> "$F/rollback-source.log"
    # 本物のupdate.shと同じく、復元の結果を last-rollback-result に書く（rollback-changedが0ならコンテナに触れる前）
    printf 'code=%s\\nstep=retag\\nchanged=%s\\n' "$(cat "$F/rollback-rc" 2>/dev/null || echo 0)" \\
      "$(cat "$F/rollback-changed" 2>/dev/null || echo 1)" > "$UPDATE_STATE_DIR/last-rollback-result"
    exit "$(cat "$F/rollback-rc" 2>/dev/null || echo 0)" ;;
esac
# 本物のupdate.shが記録に続けて書く行（イメージ、マイグレーションの数など）
[ ! -f "$F/record-extra" ] || [ ! -f "$UPDATE_STATE_DIR/previous-release.new" ] || cat "$F/record-extra" >> "$UPDATE_STATE_DIR/previous-release.new"
rc=$(cat "$F/update-rc" 2>/dev/null || echo 0)
changed=$(cat "$F/update-changed" 2>/dev/null || echo 1)
printf 'code=%s\\nstep=build\\nchanged=%s\\n' "$rc" "$changed" > "$UPDATE_STATE_DIR/last-result"
exit "$rc"
`;

let root: string;
let fake: string;
let repo: string;
let deploy: string;
let state: string;

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const read = (path: string) => readFileSync(path, 'utf8');
const updateCalls = () =>
  existsSync(join(fake, 'update-calls.log'))
    ? read(join(fake, 'update-calls.log')).trim().split('\n')
    : [];

function writeTree(dir: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

function sh(cwd: string, cmd: string) {
  const r = spawnSync('sh', ['-c', cmd], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
}

/** リリースの木の中身（版ごと） */
function releaseFiles(version: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    'package.json': `{\n  "name": "mirune",\n  "version": "${version}"\n}\n`,
    'deploy/compose.yml': `name: mirune # ${version}\n`,
    'deploy/update/update.sh': fakeUpdateSh(`NEW-${version}`),
    'deploy/update/lib.sh': `# lib ${version}\n`,
    'deploy/mirakc/Dockerfile': `FROM mirakc # ${version}\n`,
    [`notes/${version}.txt`]: `${version}\n`,
    ...extra,
  };
}

interface ReleaseOptions {
  minUpdateFrom?: string;
  /** SHA256SUMSのtar.gzの値を壊す */
  badSum?: boolean;
  provider?: 'github' | 'gitlab';
  beforeUpdate?: string;
}

/** 作り物の置き場にリリースを置く（GitHubの公開・トークンあり、GitLabの形） */
function publish(version: string, opts: ReleaseOptions = {}, extra: Record<string, string> = {}) {
  const work = mkdtempSync(join(root, 'rel-'));
  const name = `mirune-${version}`;
  const provider = opts.provider ?? 'github';
  writeTree(join(work, name), {
    ...releaseFiles(version, extra),
    'deploy/RELEASE': `version=${version}\nprovider=${provider}\nrepo=owner/mirune\nbase_url=\n`,
  });
  sh(work, `tar -czf ${name}.tar.gz ${name}`);
  writeFileSync(
    join(work, 'release.json'),
    `${JSON.stringify(
      {
        version,
        tag: `v${version}`,
        minUpdateFrom: opts.minUpdateFrom ?? '0.11.0',
        hashes: { mirakc: 'abc123', tunerPc: 'def', windowsHost: 'ghi' },
        beforeUpdate: opts.beforeUpdate ?? '',
      },
      null,
      2,
    )}\n`,
  );
  const tarSum = opts.badSum ? '0'.repeat(64) : sha256(join(work, `${name}.tar.gz`));
  writeFileSync(
    join(work, 'SHA256SUMS'),
    `${tarSum}  ${name}.tar.gz\n${sha256(join(work, 'release.json'))}  release.json\n`,
  );
  const files = [`${name}.tar.gz`, 'release.json', 'SHA256SUMS'];
  const www = join(fake, 'www');
  const put = (path: string, src: string) => {
    mkdirSync(dirname(join(www, path)), { recursive: true });
    writeFileSync(join(www, path), readFileSync(src));
  };
  const putText = (path: string, text: string) => {
    mkdirSync(dirname(join(www, path)), { recursive: true });
    writeFileSync(join(www, path), text);
  };
  // GitHub
  const assets = files.map((f, i) => ({
    url: `https://api.github.com/repos/owner/mirune/releases/assets/${100 + i}`,
    id: 100 + i,
    name: f,
    uploader: { login: 'x', url: 'https://api.github.com/users/x' },
    browser_download_url: `https://github.com/owner/mirune/releases/download/v${version}/${f}`,
  }));
  putText(
    `api.github.com/repos/owner/mirune/releases/tags/v${version}`,
    JSON.stringify(
      {
        url: 'https://api.github.com/repos/owner/mirune/releases/1',
        tag_name: `v${version}`,
        name: `v${version}`,
        assets,
      },
      null,
      2,
    ),
  );
  putText(
    'api.github.com/repos/owner/mirune/releases/latest',
    JSON.stringify({ tag_name: `v${version}` }, null, 2),
  );
  files.forEach((f, i) => {
    put(`github.com/owner/mirune/releases/download/v${version}/${f}`, join(work, f));
    put(`api.github.com/repos/owner/mirune/releases/assets/${100 + i}`, join(work, f));
  });
  // GitLab
  const project = 'gitlab.example.invalid/api/v4/projects/group%2Fmirune';
  putText(`${project}/releases/v${version}`, JSON.stringify({ tag_name: `v${version}` }));
  putText(
    `${project}/releases?per_page=20`,
    JSON.stringify([
      { tag_name: `v${version}` },
      { tag_name: 'v0.10.0' },
      { tag_name: 'v9.0.0-rc1' },
    ]),
  );
  for (const f of files) put(`${project}/packages/generic/mirune/${version}/${f}`, join(work, f));
}

/** 成果物から入れた木（0.11.0）を作る */
function installRelease(version = '0.11.0') {
  writeTree(repo, {
    ...releaseFiles(version),
    'deploy/update/update.sh': fakeUpdateSh(`OLD-${version}`),
    'deploy/RELEASE': `version=${version}\nprovider=github\nrepo=owner/mirune\nbase_url=\n`,
    'deploy/.env': 'POSTGRES_PASSWORD=secret\n',
    'deploy/compose.local.yml': 'services: {}\n',
    'deploy/.install-state/version': `${version}\n`,
    'deploy/.update-state/mirakc-a.files-hash': 'h\n',
  });
  const listed = Object.keys(releaseFiles(version)).concat('deploy/RELEASE').sort();
  writeFileSync(join(deploy, '.install-state', 'release-files'), `${listed.join('\n')}\n`);
}

function run(args: string[] = [], input = 'yes\n', extra: Record<string, string> = {}) {
  const r = spawnSync('sh', [selfUpdateSh, ...args], {
    encoding: 'utf8',
    input,
    env: {
      PATH: `${join(root, 'bin')}:${process.env.PATH ?? ''}`,
      FAKE: fake,
      DEPLOY_DIR: deploy,
      UPDATE_STATE_DIR: state,
      GIT_CONFIG_GLOBAL: '/dev/null',
      HOME: root,
      UPDATE_WEB_WAIT: '0',
      UPDATE_WEB_POLL: '1',
      ...extra,
    },
  });
  return { status: r.status, out: r.stdout + r.stderr, stdout: r.stdout };
}

/** 木の中のファイルの一覧（状態のディレクトリを除く） */
function listTree(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (rel === '.git') continue;
    if (e.isDirectory()) out.push(...listTree(dir, rel));
    else out.push(rel);
  }
  return out.sort();
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mirune-self-update-'));
  fake = join(root, 'fake');
  repo = join(root, 'mirune');
  deploy = join(repo, 'deploy');
  state = join(deploy, '.update-state');
  const bin = join(root, 'bin');
  mkdirSync(fake, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(fake, 'curl-impl'), FAKE_CURL);
  writeFileSync(join(bin, 'curl'), FAKE_CURL_ARGV);
  writeFileSync(join(bin, 'docker'), FAKE_DOCKER);
  chmodSync(join(bin, 'docker'), 0o755);
  chmodSync(join(fake, 'curl-impl'), 0o755);
  chmodSync(join(bin, 'curl'), 0o755);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('成果物から入れた木', () => {
  beforeEach(() => {
    installRelease();
    publish('0.12.0');
  });

  it('最新のリリースを取得・照合して上書きし、新しい木のupdate.shを実行する。固有のファイルは残す', () => {
    const r = run(['--include-recording', '--no-wait-convert']);
    expect(r.status, r.out).toBe(0);
    expect(read(join(repo, 'package.json'))).toContain('"0.12.0"');
    expect(read(join(deploy, 'RELEASE'))).toContain('version=0.12.0');
    // 前のリリースにあって新しいリリースにないファイルは削除する
    expect(existsSync(join(repo, 'notes/0.11.0.txt'))).toBe(false);
    expect(existsSync(join(repo, 'notes/0.12.0.txt'))).toBe(true);
    // この環境の固有のもの
    expect(read(join(deploy, '.env'))).toContain('POSTGRES_PASSWORD=secret');
    expect(read(join(deploy, 'compose.local.yml'))).toBe('services: {}\n');
    expect(read(join(deploy, '.install-state/version'))).toBe('0.11.0\n');
    expect(read(join(state, 'mirakc-a.files-hash'))).toBe('h\n');
    expect(read(join(deploy, '.install-state/release-files'))).toContain('notes/0.12.0.txt');
    // 新しい木のupdate.shに、引数をそのまま渡す
    expect(updateCalls()).toEqual([
      'NEW-0.12.0 --include-recording --no-wait-convert parent=self-update tree= hash=',
    ]);
    // 更新の前の状態と、前のソースの控え
    const prev = read(join(state, 'previous-release.new'));
    expect(prev).toContain('version=0.11.0\n');
    expect(prev).toMatch(/source=tar:.*source-0\.11\.0\.tar\.gz/);
    expect(existsSync(join(state, 'source-0.11.0.tar.gz'))).toBe(true);
    expect(existsSync(join(state, 'lock'))).toBe(false);
  });

  it('全録の同意の引数は、指定がなければupdate.shへ渡さない', () => {
    const r = run([]);
    expect(r.status, r.out).toBe(0);
    expect(updateCalls()[0]).toBe('NEW-0.12.0 parent=self-update tree= hash=');
  });

  it('.envに取得元がなければ、deploy/RELEASEの値を転記する', () => {
    expect(run([]).status).toBe(0);
    const env = read(join(deploy, '.env'));
    expect(env).toContain('MIRUNE_RELEASE_PROVIDER=github\n');
    expect(env).toContain('MIRUNE_RELEASE_REPO=owner/mirune\n');
  });

  it('照合が一致しなければ、何も変更せずに停止する', () => {
    publish('0.12.0', { badSum: true });
    const before = listTree(repo).map((f) => [f, read(join(repo, f))]);
    const r = run([]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('SHA256SUMSと一致しません');
    expect(updateCalls()).toEqual([]);
    expect(existsSync(join(state, 'download/0.12.0'))).toBe(false);
    const after = listTree(repo).map((f) => [f, read(join(repo, f))]);
    expect(after).toEqual(before);
  });

  it('minUpdateFromより古い環境からは更新せず、手順書を案内する', () => {
    publish('0.12.0', { minUpdateFrom: '0.11.5' });
    const r = run([]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('0.11.5以降が必要です');
    expect(r.out).toContain('docs/runbook/install.md');
    expect(read(join(repo, 'package.json'))).toContain('"0.11.0"');
    expect(updateCalls()).toEqual([]);
  });

  it('現在より古いバージョンは拒否する', () => {
    publish('0.10.0');
    const r = run(['--to', 'v0.10.0']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('古いバージョン');
    expect(updateCalls()).toEqual([]);
  });

  it('バージョンの形が不正なら拒否する', () => {
    const r = run(['--to', 'v0.12']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('v<大>.<中>.<小>');
  });

  it('--planは、取得と照合と見込みのみを行い、ソース・.env・状態を変更しない', () => {
    publish('0.12.0', { beforeUpdate: '設定を見直す\n2行目' });
    const before = listTree(repo).map((f) => [f, read(join(repo, f))]);
    const r = run(['--plan', '--include-recording']);
    expect(r.status, r.out).toBe(0);
    const plan = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(plan).toMatchObject({
      current: '0.11.0',
      target: '0.12.0',
      tag: 'v0.12.0',
      minUpdateFrom: '0.11.0',
      beforeUpdate: '設定を見直す\n2行目',
      source: { kind: 'release', clean: null },
      plan: { recording: { state: 'none' } },
    });
    // 新しい木（展開したもの）のupdate.sh --planを、新しい木とrelease.jsonの指紋を渡して実行する
    const call = updateCalls()[0] ?? '';
    expect(call).toMatch(
      /^NEW-0\.12\.0 --plan --include-recording parent=self-update tree=\/.+mirune-0\.12\.0 hash=abc123$/,
    );
    const after = listTree(repo)
      .filter((f) => !f.startsWith('deploy/.update-state/download/'))
      .map((f) => [f, read(join(repo, f))]);
    expect(after).toEqual(before);
    expect(existsSync(join(state, 'previous-release.new'))).toBe(false);
  });

  it('確認にyes以外を答えると、何も変更しない。--yesで確認を省略する', () => {
    const r = run([], 'no\n');
    expect(r.status).toBe(0);
    expect(r.out).toContain('更新を中止しました');
    expect(read(join(repo, 'package.json'))).toContain('"0.11.0"');
    expect(updateCalls()).toEqual([]);
    expect(run(['--yes'], '').status).toBe(0);
    expect(read(join(repo, 'package.json'))).toContain('"0.12.0"');
  });

  it('すでに最新なら、何もしない', () => {
    publish('0.11.0');
    const r = run([]);
    expect(r.status).toBe(0);
    expect(r.out).toContain('すでに最新のバージョンです');
    expect(updateCalls()).toEqual([]);
  });

  it('コンテナに触れる前（build）にupdate.shが失敗したら、ソースを元に戻す', () => {
    writeFileSync(join(fake, 'update-rc'), '1');
    writeFileSync(join(fake, 'update-changed'), '0');
    const before = listTree(repo)
      .filter((f) => !f.startsWith('deploy/.update-state/') && f !== 'deploy/.env')
      .map((f) => [f, read(join(repo, f))]);
    const r = run([]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('ソースを0.11.0に戻しました');
    const after = listTree(repo)
      .filter((f) => !f.startsWith('deploy/.update-state/') && f !== 'deploy/.env')
      .map((f) => [f, read(join(repo, f))]);
    expect(after).toEqual(before);
    expect(existsSync(join(state, 'previous-release.new'))).toBe(false);
  });

  it('コンテナに触れたあとの失敗では、ソースは新しいままにする', () => {
    writeFileSync(join(fake, 'update-rc'), '1');
    writeFileSync(join(fake, 'update-changed'), '1');
    const r = run([]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('ソースは0.12.0のままです');
    expect(read(join(repo, 'package.json'))).toContain('"0.12.0"');
  });

  it('途中で停止した更新を同じバージョンでやり直すときは、置き換えず、1つ前の記録と控えを残す', () => {
    writeFileSync(join(fake, 'update-rc'), '1');
    writeFileSync(join(fake, 'update-changed'), '1');
    expect(run([]).status).toBe(1);
    rmSync(join(fake, 'update-rc'));
    const r = run(['--to', 'v0.12.0']);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('ソースはすでに0.12.0です');
    expect(updateCalls()).toHaveLength(2);
    expect(read(join(state, 'previous-release.new'))).toContain('version=0.11.0\n');
    expect(existsSync(join(state, 'source-0.11.0.tar.gz'))).toBe(true);
    expect(existsSync(join(state, 'source-0.12.0.tar.gz'))).toBe(false);
  });

  it('二重の実行を防ぐ。動作しているプロセスの印があれば中止し、残っただけの印は引き継ぐ', () => {
    mkdirSync(join(state, 'lock'), { recursive: true });
    writeFileSync(join(state, 'lock', 'pid'), `${process.pid}\n`);
    const r = run([]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('ほかの更新が実行中です');
    expect(existsSync(join(state, 'lock'))).toBe(true);
    expect(updateCalls()).toEqual([]);

    // 終わったプロセスの印
    const dead = spawnSync('sh', ['-c', 'echo $$']).stdout.toString().trim();
    writeFileSync(join(state, 'lock', 'pid'), `${dead}\n`);
    expect(run([]).status).toBe(0);
    expect(existsSync(join(state, 'lock'))).toBe(false);
  });

  it('update.shが実行中なら中止する', () => {
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'running'), `${process.pid}\n`);
    const r = run([]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('update.sh）が実行中です');
  });

  it('トークンは、curlの引数に出さず、設定として渡す。公開されていないリポジトリはAPIの成果物のURLから取得する', () => {
    writeFileSync(
      join(deploy, '.env'),
      'MIRUNE_RELEASE_PROVIDER=github\nMIRUNE_RELEASE_REPO=owner/mirune\nMIRUNE_RELEASE_TOKEN=tok_secret123\n',
    );
    const r = run([]);
    expect(r.status, r.out).toBe(0);
    expect(read(join(fake, 'curl-argv.log'))).not.toContain('tok_secret123');
    expect(read(join(fake, 'curl-headers.log'))).toContain('Authorization: Bearer tok_secret123');
    expect(read(join(fake, 'curl.log'))).toContain(
      'https://api.github.com/repos/owner/mirune/releases/assets/100',
    );
    expect(r.out).not.toContain('tok_secret123');
  });
});

describe('rootで実行したとき（画面からの更新）', () => {
  let owner: string;
  /** 作り物のchownに渡った引数（1行に1つ） */
  const chowned = () =>
    existsSync(join(fake, 'chown.log')) ? read(join(fake, 'chown.log')).trim().split('\n') : [];

  beforeEach(() => {
    installRelease();
    publish('0.12.0', {}, { 'apps/new-dir/route.ts': 'new\n' });
    const bin = join(root, 'bin');
    writeFileSync(
      join(bin, 'id'),
      '#!/bin/sh\nif [ "$1" = -u ]; then echo 0; else exec /usr/bin/id "$@"; fi\n',
    );
    writeFileSync(
      join(bin, 'chown'),
      '#!/bin/sh\nfor a; do printf \'%s\\n\' "$a"; done >>"$FAKE/chown.log"\n',
    );
    chmodSync(join(bin, 'id'), 0o755);
    chmodSync(join(bin, 'chown'), 0o755);
    // rootのCIでは、deploy/をroot以外の持ち物にする（rootの持ち物なら戻さない）
    if (process.getuid?.() === 0) chownSync(deploy, 1000, 1000);
    const st = statSync(deploy);
    owner = `${st.uid}:${st.gid}`;
  });

  it('展開したファイルと、展開で新しく作られたディレクトリの所有者を、deploy/の所有者に戻す', () => {
    const r = run(['--no-wait-convert']);
    expect(r.status, r.out).toBe(0);
    const args = chowned();
    expect(args).toContain(owner);
    expect(args).toEqual(
      expect.arrayContaining(['apps', 'apps/new-dir', 'apps/new-dir/route.ts', 'notes/0.12.0.txt']),
    );
    // この環境の固有のものは、置き換えていないので対象にしない
    expect(args).not.toContain('deploy/.env');
  });

  it('コンテナに触れる前の失敗で控えから戻したファイルも、所有者を戻す', () => {
    writeFileSync(join(fake, 'update-rc'), '1');
    writeFileSync(join(fake, 'update-changed'), '0');
    expect(run([]).status).toBe(1);
    expect(chowned()).toEqual(expect.arrayContaining(['notes', 'notes/0.11.0.txt']));
  });

  it('--rollbackで控えから戻したファイルも、所有者を戻す', () => {
    writeFileSync(
      join(fake, 'record-extra'),
      'image=mirune-web:dev sha256:aaa\nimage=mirune-mirakc:dev sha256:ccc\nmigrations_before=64\nmigrations_after=64\n',
    );
    writeFileSync(join(fake, 'update-rc'), '1');
    writeFileSync(join(fake, 'update-changed'), '1');
    expect(run([]).status).toBe(1);
    rmSync(join(fake, 'chown.log'), { force: true });
    const r = run(['--rollback', '--yes']);
    expect(r.status, r.out).toBe(0);
    expect(chowned()).toEqual(expect.arrayContaining([owner, 'notes', 'notes/0.11.0.txt']));
  });
});

describe('チューナーPC（--tuner-pc）', () => {
  let data: string;
  const tunerSh = (mark: string) =>
    `#!/bin/sh\necho "${mark}\${*:+ $*}" >> "$FAKE/tuner-calls.log"\nexit "$(cat "$FAKE/tuner-rc" 2>/dev/null || echo 0)"\n`;
  const calls = () =>
    existsSync(join(fake, 'tuner-calls.log')) ? read(join(fake, 'tuner-calls.log')).trim() : '';
  const tuner = (args: string[] = [], input = 'yes\n') =>
    run(['--tuner-pc', ...args], input, { MIRUNE_TUNER_DATA_DIR: data });

  beforeEach(() => {
    installRelease();
    rmSync(join(deploy, '.env'));
    writeTree(repo, { 'deploy/install/tuner-pc.sh': tunerSh('OLD') });
    data = join(root, 'data');
    mkdirSync(data);
    writeFileSync(
      join(data, 'release.env'),
      'MIRUNE_RELEASE_PROVIDER=github\nMIRUNE_RELEASE_REPO=owner/mirune\n',
    );
  });

  it('ソースを置き換えて、新しい木のtuner-pc.shを--yesなしで実行する', () => {
    publish(
      '0.12.0',
      { minUpdateFrom: '0.11.5' },
      { 'deploy/install/tuner-pc.sh': tunerSh('NEW') },
    );
    const r = tuner(['--yes']);
    expect(r.status, r.out).toBe(0);
    expect(calls()).toBe('NEW');
    expect(updateCalls()).toEqual([]);
    expect(read(join(repo, 'package.json'))).toContain('0.12.0');
  });

  it('644で作成された取得元の記録を、600にする（トークンを含むことがあるため）', () => {
    chmodSync(join(data, 'release.env'), 0o644);
    publish('0.12.0', {}, { 'deploy/install/tuner-pc.sh': tunerSh('NEW') });
    expect(tuner(['--yes']).status).toBe(0);
    expect(statSync(join(data, 'release.env')).mode & 0o777).toBe(0o600);
  });

  it('失敗してもソースは戻さず、もう一度実行する方法を表示する', () => {
    publish('0.12.0', {}, { 'deploy/install/tuner-pc.sh': tunerSh('NEW') });
    writeFileSync(join(fake, 'tuner-rc'), '1\n');
    const r = tuner(['--yes']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('./install/install.sh --tuner-pc を実行してください');
    expect(read(join(repo, 'package.json'))).toContain('0.12.0');
  });

  it('録画サーバー一式があるマシンと、録画サーバーの更新のオプションは拒否する', () => {
    expect(tuner(['--plan']).status).toBe(1);
    writeFileSync(join(deploy, '.env'), 'A=1\n');
    expect(tuner().out).toContain('--tuner-pcを付けずに実行してください');
    expect(calls()).toBe('');
  });

  it('取得元の記録がなければ、tuner-pc.shの実行を案内する', () => {
    rmSync(join(data, 'release.env'));
    rmSync(join(deploy, 'RELEASE'));
    writeTree(repo, { 'deploy/RELEASE': 'version=0.11.0\n' });
    const r = tuner();
    expect(r.status).toBe(1);
    expect(r.out).toContain('--set RELEASE_SOURCE=yes');
  });
});

describe('取得元の設定', () => {
  beforeEach(() => {
    installRelease();
  });

  it('GitLabは、プロジェクトのパスを符号化したAPIと汎用パッケージから取得し、正式版のうち最も新しいものを選ぶ', () => {
    publish('0.12.0', { provider: 'gitlab' });
    writeFileSync(
      join(deploy, '.env'),
      'MIRUNE_RELEASE_PROVIDER=gitlab\nMIRUNE_RELEASE_REPO=group/mirune\nMIRUNE_RELEASE_BASE_URL=https://gitlab.example.invalid/\nMIRUNE_RELEASE_TOKEN=glpat-abc\n',
    );
    const r = run([]);
    expect(r.status, r.out).toBe(0);
    const urls = read(join(fake, 'curl.log'));
    expect(urls).toContain(
      'https://gitlab.example.invalid/api/v4/projects/group%2Fmirune/releases?per_page=20',
    );
    expect(urls).toContain(
      'https://gitlab.example.invalid/api/v4/projects/group%2Fmirune/packages/generic/mirune/0.12.0/mirune-0.12.0.tar.gz',
    );
    expect(read(join(fake, 'curl-headers.log'))).toContain('PRIVATE-TOKEN: glpat-abc');
    expect(read(join(repo, 'package.json'))).toContain('"0.12.0"');
  });

  it('httpのGitLabは拒否する', () => {
    writeFileSync(
      join(deploy, '.env'),
      'MIRUNE_RELEASE_PROVIDER=gitlab\nMIRUNE_RELEASE_REPO=group/mirune\nMIRUNE_RELEASE_BASE_URL=http://gitlab.example.invalid\n',
    );
    const r = run([]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('httpsのみ');
  });

  it('noneなら確認しない', () => {
    writeFileSync(join(deploy, '.env'), 'MIRUNE_RELEASE_PROVIDER=none\n');
    const r = run([]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('確認しない設定です');
  });

  it('gitの木でも成果物の木でもなければ、手順書を案内する', () => {
    rmSync(join(deploy, 'RELEASE'));
    const r = run([]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('install-windows.md');
  });
});

describe('gitの木', () => {
  let origin: string;

  beforeEach(() => {
    origin = join(root, 'origin');
    const gitignore =
      'deploy/.env\ndeploy/compose.local.yml\ndeploy/.install-state/\ndeploy/.update-state/\n';
    writeTree(origin, {
      ...releaseFiles('0.11.0'),
      'deploy/update/update.sh': fakeUpdateSh('OLD-0.11.0'),
      '.gitignore': gitignore,
    });
    sh(origin, 'git init -q -b main && git add -A && git commit -qm v0.11.0 && git tag v0.11.0');
    sh(root, `git clone -q "${origin}" "${repo}"`);
    // 新しいバージョンは、取得元にのみある
    rmSync(join(origin, 'notes'), { recursive: true });
    writeTree(origin, releaseFiles('0.12.0'));
    sh(origin, 'git add -A && git commit -qm v0.12.0 && git tag v0.12.0');
    writeTree(repo, {
      'deploy/.env':
        'POSTGRES_PASSWORD=secret\nMIRUNE_RELEASE_PROVIDER=github\nMIRUNE_RELEASE_REPO=owner/mirune\n',
      'deploy/compose.local.yml': 'x\n',
    });
    publish('0.12.0');
  });

  const head = () => sh(repo, 'git rev-parse HEAD').trim();

  it('タグを取得してcheckoutし、新しい木のupdate.shを実行する。固有のファイルは残す', () => {
    const before = head();
    const r = run([]);
    expect(r.status, r.out).toBe(0);
    expect(head()).toBe(sh(repo, 'git rev-parse v0.12.0^{commit}').trim());
    expect(updateCalls()).toEqual(['NEW-0.12.0 parent=self-update tree= hash=']);
    expect(read(join(deploy, '.env'))).toContain('POSTGRES_PASSWORD=secret');
    expect(read(join(deploy, 'compose.local.yml'))).toBe('x\n');
    const prev = read(join(state, 'previous-release.new'));
    expect(prev).toContain(`source=git:${before}\n`);
    expect(prev).toContain('source_branch=main\n');
  });

  it('利用者の変更があれば、何も変更せずに中止する', () => {
    writeFileSync(join(repo, 'deploy/compose.yml'), 'changed\n');
    const before = head();
    const r = run([]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('ソースに変更があるため');
    expect(head()).toBe(before);
    expect(read(join(repo, 'deploy/compose.yml'))).toBe('changed\n');
    expect(updateCalls()).toEqual([]);
  });

  it('--planは、変更の有無を返し、checkoutしない', () => {
    const before = head();
    const r = run(['--plan']);
    expect(r.status, r.out).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ source: { kind: 'git', clean: true } });
    expect(head()).toBe(before);
  });

  describe('取得元が未設定のとき（docs/design/release-update.md §5.2の(3)）', () => {
    beforeEach(() => {
      // originをGitHubのURLにして、取得は手元の取得元に向ける
      sh(repo, `git remote set-url origin https://github.com/owner/mirune.git`);
      sh(repo, `git config url."${origin}".insteadOf https://github.com/owner/mirune.git`);
      mkdirSync(join(deploy, 'install'), { recursive: true });
      writeFileSync(
        join(deploy, 'install', 'lib.sh'),
        readFileSync(join(here, '..', 'install', 'lib.sh')),
      );
      writeFileSync(join(repo, '.git', 'info', 'exclude'), 'deploy/install/\n');
      writeFileSync(join(deploy, '.env'), 'POSTGRES_PASSWORD=secret\n');
    });

    it('originから推定した取得元を確認し、yesなら.envに書いて更新する（トークンは書かない）', () => {
      const r = run([], 'yes\nyes\n', { SELF_UPDATE_PROMPT: '1' });
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain('この取得元（GitHubのowner/mirune）で確認しますか');
      const env = read(join(deploy, '.env'));
      expect(env).toContain('MIRUNE_RELEASE_PROVIDER=github\nMIRUNE_RELEASE_REPO=owner/mirune\n');
      expect(env).not.toContain('TOKEN');
      expect(updateCalls()).toHaveLength(1);
    });

    it('noならnoneを書いて、更新しない', () => {
      const r = run([], 'no\n', { SELF_UPDATE_PROMPT: '1' });
      expect(r.status).toBe(1);
      expect(read(join(deploy, '.env'))).toContain('MIRUNE_RELEASE_PROVIDER=none\n');
      expect(updateCalls()).toEqual([]);
    });

    it('端末でないときは、--yesでも推定を書かずに案内して止まる', () => {
      const r = run(['--yes'], '');
      expect(r.status).toBe(1);
      expect(r.out).toContain('取得元が設定されていません');
      expect(read(join(deploy, '.env'))).toBe('POSTGRES_PASSWORD=secret\n');
    });
  });

  it('build（コンテナに触れる前）の失敗では、元のブランチに戻す', () => {
    writeFileSync(join(fake, 'update-rc'), '1');
    writeFileSync(join(fake, 'update-changed'), '0');
    const before = head();
    const r = run([]);
    expect(r.status).toBe(1);
    expect(head()).toBe(before);
    expect(sh(repo, 'git symbolic-ref --short HEAD').trim()).toBe('main');
  });
});

describe('元のバージョンへの復元（--rollback）', () => {
  const extra = (migrated: boolean) =>
    [
      'image=mirune-web:dev sha256:aaa',
      'image=mirune-mirakc:dev sha256:ccc',
      'backup=mirune-20261231-120000',
      'migrations_before=64',
      `migrations_after=${migrated ? 65 : 64}`,
      '',
    ].join('\n');
  const rollbackCalls = () => updateCalls().filter((l) => l.includes('--rollback'));
  const rollbackSource = () =>
    existsSync(join(fake, 'rollback-source.log'))
      ? read(join(fake, 'rollback-source.log')).trim()
      : '';
  const lastRollback = () => read(join(state, 'last-rollback'));

  describe('成果物から入れた木', () => {
    beforeEach(() => {
      installRelease();
      publish('0.12.0');
    });

    it('端末の--rollbackで、ソースを控えから戻し、今の木のupdate.shで復元する。新しい版で増えたファイルは削除する', () => {
      writeFileSync(join(fake, 'record-extra'), extra(false));
      writeFileSync(join(fake, 'update-rc'), '1');
      writeFileSync(join(fake, 'update-changed'), '1');
      expect(run([]).status).toBe(1);
      // webは応答している（自動の復元はしない）
      expect(rollbackCalls()).toEqual([]);
      expect(read(join(repo, 'package.json'))).toContain('"0.12.0"');
      const r = run(['--rollback', '--yes']);
      expect(r.status, r.out).toBe(0);
      expect(read(join(repo, 'package.json'))).toContain('"0.11.0"');
      expect(existsSync(join(repo, 'notes/0.12.0.txt'))).toBe(false);
      expect(existsSync(join(repo, 'notes/0.11.0.txt'))).toBe(true);
      expect(read(join(deploy, '.env'))).toContain('POSTGRES_PASSWORD=secret');
      expect(read(join(deploy, '.install-state/release-files'))).toContain('notes/0.11.0.txt');
      // 復元のupdate.shは、ソースを戻す前の今の木（0.12.0）のもの。ソースを戻したあとで呼ぶ
      expect(rollbackCalls()).toEqual([
        `NEW-0.12.0 --rollback --record ${join(state, 'previous-release.new')} parent=self-update tree= hash=`,
      ]);
      expect(rollbackSource()).toBe('source=0.11.0');
      expect(lastRollback()).toBe('auto=0\ncode=0\nversion=0.11.0\ndatabase_restored=0\n');
      expect(r.out).toContain('元のバージョン（0.11.0）に復元しました。');
    });

    it('復元がコンテナに触れる前に失敗したら、ソースを今のバージョンに戻す（増えたファイルも消す）', () => {
      writeFileSync(join(fake, 'record-extra'), extra(false));
      writeFileSync(join(fake, 'update-rc'), '1');
      writeFileSync(join(fake, 'update-changed'), '1');
      expect(run([]).status).toBe(1);
      writeFileSync(join(fake, 'rollback-rc'), '1');
      writeFileSync(join(fake, 'rollback-changed'), '0');
      const r = run(['--rollback', '--yes']);
      expect(r.status).toBe(1);
      // 復元のupdate.shは、元のバージョンのソースで呼ばれた
      expect(rollbackSource()).toBe('source=0.11.0');
      // そのあと、今のバージョン（0.12.0）のソースに戻す
      expect(read(join(repo, 'package.json'))).toContain('"0.12.0"');
      expect(read(join(deploy, 'RELEASE'))).toContain('version=0.12.0');
      expect(existsSync(join(repo, 'notes/0.12.0.txt'))).toBe(true);
      expect(existsSync(join(repo, 'notes/0.11.0.txt'))).toBe(false);
      expect(read(join(deploy, '.install-state/release-files'))).toContain('notes/0.12.0.txt');
      expect(read(join(deploy, '.install-state/release-files'))).not.toContain('notes/0.11.0.txt');
      expect(read(join(deploy, '.env'))).toContain('POSTGRES_PASSWORD=secret');
      expect(r.out).toContain(
        'ソースは今のバージョン（0.12.0）の位置に戻してあります（何も変更していません）',
      );
      // 今のバージョンのソースの控えは、戻したあとに消す。元のバージョンの控えと記録は残し、もう一度復元できる
      expect(existsSync(join(state, 'rollback-undo-source.tar.gz'))).toBe(false);
      expect(existsSync(join(state, 'source-0.11.0.tar.gz'))).toBe(true);
      expect(read(join(state, 'previous-release.new'))).not.toContain('rolled_back_at=');
      expect(lastRollback()).toBe('auto=0\ncode=1\nversion=0.11.0\ndatabase_restored=0\n');
      rmSync(join(fake, 'rollback-rc'));
      rmSync(join(fake, 'rollback-changed'));
      expect(run(['--rollback', '--yes']).status).toBe(0);
      expect(read(join(repo, 'package.json'))).toContain('"0.11.0"');
    });

    it('復元がコンテナに触れたあとで失敗したら、ソースは元のバージョンのままにする', () => {
      writeFileSync(join(fake, 'record-extra'), extra(false));
      expect(run([]).status).toBe(0);
      writeFileSync(join(fake, 'rollback-rc'), '1');
      const r = run(['--rollback', '--yes']);
      expect(r.status).toBe(1);
      expect(read(join(repo, 'package.json'))).toContain('"0.11.0"');
      expect(r.out).toContain('復元は途中で停止しました');
    });

    it('元のバージョンのイメージが残っていなければ、ソースに触れずに中止する', () => {
      writeFileSync(join(fake, 'record-extra'), extra(false));
      expect(run([]).status).toBe(0);
      // mirakcのイメージは復元で戻さないので、残っていなくてよい
      writeFileSync(join(fake, 'missing-images'), 'sha256:ccc\n');
      expect(run(['--rollback', '--yes']).status).toBe(0);
      expect(read(join(repo, 'package.json'))).toContain('"0.11.0"');
    });

    it('元のバージョンのイメージ（mirakc以外）が1つでも残っていなければ、ソースにもコンテナにも触れずに中止する', () => {
      writeFileSync(join(fake, 'record-extra'), extra(false));
      expect(run([]).status).toBe(0);
      writeFileSync(join(fake, 'missing-images'), 'sha256:aaa\n');
      const r = run(['--rollback', '--yes']);
      expect(r.status).toBe(1);
      expect(r.out).toContain(
        '元のバージョンのイメージ（mirune-web:dev）が残っていないため、復元できません（何も変更していません）。',
      );
      expect(rollbackCalls()).toEqual([]);
      expect(read(join(repo, 'package.json'))).toContain('"0.12.0"');
      expect(existsSync(join(repo, 'notes/0.12.0.txt'))).toBe(true);
      expect(existsSync(join(state, 'rollback-undo-source.tar.gz'))).toBe(false);
      expect(lastRollback()).toBe('auto=0\ncode=1\nversion=0.11.0\ndatabase_restored=0\n');
    });

    it('マイグレーションを適用していた更新では、--yesのみなら指定を求めて何も変更しない。--keep-databaseなら戻さない', () => {
      writeFileSync(join(fake, 'record-extra'), extra(true));
      expect(run([]).status).toBe(0);
      const rec = join(state, 'previous-release.new');
      const only = run(['--rollback', '--yes']);
      expect(only.status).toBe(1);
      expect(only.out).toContain('--restore-database');
      expect(only.out).toContain('--keep-database');
      expect(only.out).toContain('何も変更していません');
      expect(rollbackCalls()).toEqual([]);
      expect(read(join(repo, 'package.json'))).toContain('"0.12.0"');
      expect(run(['--rollback', '--keep-database', '--yes']).status).toBe(0);
      expect(rollbackCalls()[0]).toBe(
        `NEW-0.12.0 --rollback --record ${rec} parent=self-update tree= hash=`,
      );
      expect(lastRollback()).toContain('database_restored=0\n');
    });

    it('--rollback --no-wait-convertは、復元のupdate.shに--no-wait-convertを渡す', () => {
      writeFileSync(join(fake, 'record-extra'), extra(false));
      expect(run([]).status).toBe(0);
      const rec = join(state, 'previous-release.new');
      expect(run(['--rollback', '--no-wait-convert', '--yes']).status).toBe(0);
      expect(rollbackCalls()[0]).toBe(
        `NEW-0.12.0 --rollback --record ${rec} --no-wait-convert parent=self-update tree= hash=`,
      );
    });

    it('データベースも戻すのは、--restore-databaseの指定か、表示を見たうえでの端末のyesの入力のとき', () => {
      writeFileSync(join(fake, 'record-extra'), extra(true));
      expect(run([]).status).toBe(0);
      const rec = join(state, 'previous-release.new');
      const r = run(['--rollback'], 'yes\n');
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain('更新のあとに行った変更（予約、設定など）は失われます。');
      expect(rollbackCalls()).toEqual([
        `NEW-0.12.0 --rollback --record ${rec} --restore-database parent=self-update tree= hash=`,
      ]);
      expect(lastRollback()).toContain('database_restored=1\n');
    });

    it('--restore-database --yesなら、確認なしでデータベースも戻す', () => {
      writeFileSync(join(fake, 'record-extra'), extra(true));
      expect(run([]).status).toBe(0);
      expect(run(['--rollback', '--restore-database', '--yes'], '').status).toBe(0);
      expect(rollbackCalls()[0]).toContain('--restore-database');
    });

    it('確認でyes以外を答えると、何も変更しない。データベースも戻すことと、失われる変更を表示する', () => {
      writeFileSync(join(fake, 'record-extra'), extra(true));
      expect(run([]).status).toBe(0);
      const r = run(['--rollback'], 'no\n');
      expect(r.status).toBe(0);
      expect(r.out).toContain(
        'データベースも更新の直前（mirune-20261231-120000）の状態に復元します',
      );
      expect(r.out).toContain('更新のあとに行った変更（予約、設定など）は失われます。');
      expect(r.out).toContain('全録（mirakc-a）には触れません');
      expect(r.out).toContain('復元を中止しました');
      expect(rollbackCalls()).toEqual([]);
      expect(read(join(repo, 'package.json'))).toContain('"0.12.0"');
    });

    it('記録がなければ、または復元済みなら、何も変更せずに中止する', () => {
      const r = run(['--rollback', '--yes']);
      expect(r.status).toBe(1);
      expect(r.out).toContain('元のバージョンに復元するための記録がありません');
      writeFileSync(join(fake, 'record-extra'), extra(false));
      expect(run([]).status).toBe(0);
      writeFileSync(
        join(state, 'previous-release.new'),
        `${read(join(state, 'previous-release.new'))}rolled_back_at=1\n`,
      );
      const again = run(['--rollback', '--yes']);
      expect(again.status).toBe(1);
      expect(again.out).toContain('すでに完了しています');
      expect(rollbackCalls()).toEqual([]);
    });

    it('--rollbackは、--to・--include-recording・--planとは組み合わせられない', () => {
      expect(run(['--rollback', '--include-recording']).status).toBe(1);
      expect(run(['--rollback', '--to', 'v0.12.0']).status).toBe(1);
      expect(run(['--rollback', '--plan']).status).toBe(1);
      expect(run(['--restore-database']).status).toBe(1);
      expect(updateCalls()).toEqual([]);
    });

    describe('自動の復元', () => {
      beforeEach(() => {
        writeFileSync(join(fake, 'record-extra'), extra(true));
        writeFileSync(join(fake, 'update-rc'), '1');
        writeFileSync(join(fake, 'update-changed'), '1');
      });

      it('コンテナに触れたあとで失敗し、webが動作していなければ、データベースも含めて自動で復元する', () => {
        writeFileSync(join(fake, 'web-down'), '');
        const r = run([]);
        expect(r.status).toBe(1);
        expect(rollbackCalls()).toEqual([
          `NEW-0.12.0 --rollback --record ${join(state, 'previous-release.new')} --restore-database parent=self-update tree= hash=`,
        ]);
        expect(read(join(repo, 'package.json'))).toContain('"0.11.0"');
        expect(lastRollback()).toBe('auto=1\ncode=0\nversion=0.11.0\ndatabase_restored=1\n');
        expect(r.out).toContain('元のバージョン（0.11.0）に復元しました。');
        expect(r.out).toContain('全録（mirakc-a）には触れていません。');
      });

      it('webがunhealthyのままでも、自動で復元する', () => {
        writeFileSync(join(fake, 'web-health'), 'unhealthy\n');
        expect(run([]).status).toBe(1);
        expect(rollbackCalls()).toHaveLength(1);
      });

      it('webが応答していれば（healthy、またはヘルスチェックなし）、自動では復元しない', () => {
        expect(run([]).status).toBe(1);
        writeFileSync(join(fake, 'web-health'), 'none\n');
        const r = run(['--to', 'v0.12.0']);
        expect(r.status).toBe(1);
        expect(rollbackCalls()).toEqual([]);
        expect(r.out).toContain('./update/self-update.sh --rollback');
        expect(existsSync(join(state, 'last-rollback'))).toBe(false);
      });

      it('コンテナに触れる前の失敗では、webが動作していなくても自動の復元はしない（ソースを戻すのみ）', () => {
        writeFileSync(join(fake, 'update-changed'), '0');
        writeFileSync(join(fake, 'web-down'), '');
        const r = run([]);
        expect(r.status).toBe(1);
        expect(rollbackCalls()).toEqual([]);
        expect(r.out).toContain('ソースを0.11.0に戻しました');
      });

      it('自動の復元がコンテナに触れる前に失敗したら、ソースを更新先のバージョンに戻し、元のバージョンの控えは残す', () => {
        writeFileSync(join(fake, 'web-down'), '');
        writeFileSync(join(fake, 'rollback-rc'), '1');
        writeFileSync(join(fake, 'rollback-changed'), '0');
        const r = run([]);
        expect(r.status).toBe(1);
        expect(read(join(repo, 'package.json'))).toContain('"0.12.0"');
        expect(r.out).toContain('ソースは今のバージョン（0.12.0）の位置に戻してあります');
        expect(read(join(state, 'previous-release.new'))).toMatch(
          /source=tar:.*source-0\.11\.0\.tar\.gz/,
        );
        expect(existsSync(join(state, 'source-0.11.0.tar.gz'))).toBe(true);
      });

      it('自動の復元に失敗したら、結果に残し、手順書を案内する', () => {
        writeFileSync(join(fake, 'web-down'), '');
        writeFileSync(join(fake, 'rollback-rc'), '1');
        const r = run([]);
        expect(r.status).toBe(1);
        expect(lastRollback()).toBe('auto=1\ncode=1\nversion=0.11.0\ndatabase_restored=0\n');
        expect(r.out).toContain('自動で復元できませんでした');
      });
    });
  });

  describe('gitの木', () => {
    let origin: string;

    beforeEach(() => {
      origin = join(root, 'origin');
      writeTree(origin, {
        ...releaseFiles('0.11.0'),
        'deploy/update/update.sh': fakeUpdateSh('OLD-0.11.0'),
        '.gitignore':
          'deploy/.env\ndeploy/compose.local.yml\ndeploy/.install-state/\ndeploy/.update-state/\n',
      });
      sh(origin, 'git init -q -b main && git add -A && git commit -qm v0.11.0 && git tag v0.11.0');
      sh(root, `git clone -q "${origin}" "${repo}"`);
      writeTree(origin, releaseFiles('0.12.0'));
      sh(origin, 'git add -A && git commit -qm v0.12.0 && git tag v0.12.0');
      writeTree(repo, {
        'deploy/.env':
          'POSTGRES_PASSWORD=secret\nMIRUNE_RELEASE_PROVIDER=github\nMIRUNE_RELEASE_REPO=owner/mirune\n',
      });
      publish('0.12.0');
      writeFileSync(join(fake, 'record-extra'), extra(false));
    });

    const head = () => sh(repo, 'git rev-parse HEAD').trim();

    it('記録のコミットとブランチに戻してから、今の木のupdate.shで復元する', () => {
      const before = head();
      expect(run([]).status).toBe(0);
      expect(head()).not.toBe(before);
      const r = run(['--rollback', '--yes']);
      expect(r.status, r.out).toBe(0);
      expect(head()).toBe(before);
      expect(sh(repo, 'git symbolic-ref --short HEAD').trim()).toBe('main');
      expect(rollbackCalls()[0]).toMatch(/^NEW-0\.12\.0 --rollback --record /);
      expect(rollbackSource()).toBe('source=0.11.0');
    });

    it('復元がコンテナに触れる前に失敗したら、ソースを今のバージョンのコミットに戻す', () => {
      expect(run([]).status).toBe(0);
      const after = head();
      writeFileSync(join(fake, 'rollback-rc'), '1');
      writeFileSync(join(fake, 'rollback-changed'), '0');
      const r = run(['--rollback', '--yes']);
      expect(r.status).toBe(1);
      expect(rollbackSource()).toBe('source=0.11.0');
      expect(head()).toBe(after);
      expect(read(join(repo, 'package.json'))).toContain('"0.12.0"');
      expect(r.out).toContain('（何も変更していません）');
    });

    it('元のバージョンのイメージが残っていなければ、gitの木も切り替えない', () => {
      expect(run([]).status).toBe(0);
      const after = head();
      writeFileSync(join(fake, 'missing-images'), 'sha256:aaa\n');
      expect(run(['--rollback', '--yes']).status).toBe(1);
      expect(head()).toBe(after);
      expect(rollbackCalls()).toEqual([]);
    });

    it('利用者の変更があれば、ソースもコンテナも変更せずに中止する', () => {
      expect(run([]).status).toBe(0);
      const after = head();
      writeFileSync(join(repo, 'deploy/compose.yml'), 'changed\n');
      const r = run(['--rollback', '--yes']);
      expect(r.status).toBe(1);
      expect(r.out).toContain('ソースに変更があるため');
      expect(head()).toBe(after);
      expect(rollbackCalls()).toEqual([]);
      expect(lastRollback()).toContain('code=1\n');
    });
  });
});
