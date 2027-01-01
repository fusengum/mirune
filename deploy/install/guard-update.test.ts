import { spawnSync } from 'node:child_process';
import {
  chmodSync,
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
import { linkRealTools, testShell } from './harness';

/*
 * guardの画面からの更新の作業（docs/design/release-update.md §7.1・§7.2・§7.4）。
 * - update-task.sh：docker は作り物。psql の呼び出し（標準入力のSQLと -v の変数）を記録し、取得の行・古い行・
 *   実行役のコンテナの状態を返す。実行役の起動（docker run）は引数を記録するのみ
 * - update-run.sh：docker（psql）は作り物、ホストの名前空間に入るコマンド（UPDATE_NSENTER）も作り物にし、
 *   受け取った引数と標準入力を記録して、self-update.sh の代わりの台本（behavior.sh）を実行する
 * 全録の同意：includeRecording がJSONの真偽値の true のときのみ --include-recording を渡し、ほかの形では渡さないか失敗にする。
 * 実行役の標準入力は /dev/null で、yes を流しても届かない（同意のない再作成の道筋がないこと）。
 */

const here = dirname(fileURLToPath(import.meta.url));
const deployDir = join(here, '..');
const updateTask = join(deployDir, 'storage', 'update-task.sh');
const updateRun = join(deployDir, 'storage', 'update-run.sh');
const US = '\x1f';

let root: string;
let bin: string;
let d: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mirune-guard-update-'));
  bin = join(root, 'bin');
  mkdirSync(bin);
  linkRealTools(bin);
  d = join(root, 'docker');
  mkdirSync(d);
  fakeDocker();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function tool(name: string, body: string) {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}

/**
 * docker の作り物。psql の呼び出しは psql-N.sql（標準入力）と psql-N.args（引数）に残す。
 * 古い行の一覧（SELECT id）には stale.out、取得（RETURNING）には claim.out を1回だけ返す。
 * inspect は updater.state（実行役の状態）・mount.out（/deploy の元）・exit.code を返す。
 * ps の label=mirune.update-task には running-task.out（動作中）・any-task.out（終わったものも）を返す
 */
function fakeDocker() {
  tool(
    'docker',
    `D='${d}'
case "$1" in
  ps)
    case "$*" in
      *service=postgres*) [ -f "$D/no-pg" ] || echo pg1 ;;
      *service=guard*) echo guard1 ;;
      *mirune.update-task=*status=running*) [ ! -f "$D/running-task.out" ] || cat "$D/running-task.out" ;;
      *mirune.update-task=*) [ ! -f "$D/any-task.out" ] || cat "$D/any-task.out" ;;
    esac ;;
  exec)
    [ ! -f "$D/psql-fail" ] || { cat >/dev/null; exit 1; }
    n=$(ls "$D" | grep -c '^psql-.*\\.sql$' || true)
    printf '%s\\n' "$@" >"$D/psql-$n.args"
    cat >"$D/psql-$n.sql"
    if grep -q 'skipConvertWait' "$D/psql-$n.sql"; then
      [ ! -f "$D/skip.out" ] || cat "$D/skip.out"
    elif grep -q 'RETURNING id' "$D/psql-$n.sql"; then
      if [ -f "$D/claim.out" ]; then cat "$D/claim.out"; rm -f "$D/claim.out"; fi
    elif grep -q '^SELECT id FROM setup_tasks' "$D/psql-$n.sql"; then
      [ ! -f "$D/stale.out" ] || cat "$D/stale.out"
    fi ;;
  inspect)
    case "$*" in
      *State.Status*) [ -f "$D/updater.state" ] && cat "$D/updater.state" || exit 1 ;;
      *Mounts*) [ ! -f "$D/mount.out" ] || cat "$D/mount.out" ;;
      *ExitCode*) cat "$D/exit.code" 2>/dev/null || echo 1 ;;
    esac ;;
  logs) echo 'エラー：最後のログ' ;;
  rm) echo "$*" >>"$D/rm.log" ;;
  run) printf '%s\\n' "$@" >"$D/run.args"; exit "$(cat "$D/run.rc" 2>/dev/null || echo 0)" ;;
esac`,
  );
}

function sqls() {
  return readdirSync(d)
    .filter((f) => /^psql-\d+\.sql$/.test(f))
    .sort((a, b) => Number(a.slice(5, -4)) - Number(b.slice(5, -4)))
    .map((f) => {
      const args = readFileSync(join(d, f.replace('.sql', '.args')), 'utf8')
        .trim()
        .split('\n');
      const vars: Record<string, string> = {};
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === '-v') {
          const [k, ...v] = (args[i + 1] ?? '').split('=');
          vars[k!] = v.join('=');
        }
      }
      return { sql: readFileSync(join(d, f), 'utf8'), vars };
    });
}

/* ---------- update-task.sh ---------- */

function task(env: Record<string, string> = {}) {
  const r = spawnSync(testShell(), [updateTask], {
    encoding: 'utf8',
    env: { PATH: bin, MIRUNE_GUARD_IMAGE: 'mirune-guard:dev', ...env },
  });
  return { status: r.status, out: r.stdout, err: r.stderr, sqls: sqls() };
}

function claim(id: number, kind: string, version: string, include = '', wait = '', restore = '') {
  writeFileSync(
    join(d, 'claim.out'),
    `${id}${US}${kind}${US}${version}${US}${include}${US}${wait}${US}${restore}\n`,
  );
}
const runArgs = () =>
  existsSync(join(d, 'run.args'))
    ? readFileSync(join(d, 'run.args'), 'utf8').trim().split('\n')
    : null;

const failedWith = (s: { sql: string; vars: Record<string, string> }[]) =>
  s.find((x) => x.sql.includes("status = 'failed', error = :'err'"))?.vars;

describe('update-task.sh', () => {
  beforeEach(() => {
    writeFileSync(join(d, 'mount.out'), '/srv/app/deploy\n');
  });

  it('queuedの行がなければ、古い行の確認と取得のみで何もしない', () => {
    const r = task();
    expect(r.status, r.err).toBe(0);
    expect(r.sqls).toHaveLength(2);
    expect(r.sqls[0]!.sql).toContain('SELECT id FROM setup_tasks');
    expect(r.sqls[0]!.vars.stale).toBe('1200');
    expect(r.sqls[1]!.sql).toContain('RETURNING id');
    expect(runArgs()).toBeNull();
  });

  it('見込みの行を取得し、切り離した特権コンテナで実行役を起動する（URLは渡さない）', () => {
    claim(5, 'update-plan', '0.12.0');
    const r = task();
    expect(r.status, r.err).toBe(0);
    const args = runArgs()!;
    expect(args.slice(0, 9)).toEqual([
      'run',
      '-d',
      '--privileged',
      '--pid=host',
      '--network=host',
      '--name',
      'mirune-updater',
      '--label',
      'mirune.update-task=5',
    ]);
    expect(args).not.toContain('--rm');
    expect(args).toContain('/srv/app/deploy:/deploy');
    expect(args).toContain('UPDATE_HOST_DEPLOY=/srv/app/deploy');
    expect(args.slice(-5)).toEqual([
      'mirune-guard:dev',
      'sh',
      '/opt/mirune/update-run.sh',
      'plan',
      'v0.12.0',
    ]);
    expect(args.join(' ')).not.toMatch(/https?:/);
    expect(r.out).toContain('作業5（update-plan、v0.12.0');
  });

  it('実行は、includeRecordingがJSONの真偽値のtrueのときのみ--include-recordingを渡す', () => {
    claim(6, 'update-apply', '0.12.0', 'true', 'true');
    task();
    expect(runArgs()!.slice(-3)).toEqual(['apply', 'v0.12.0', '--include-recording']);

    rmSync(join(d, 'run.args'));
    claim(7, 'update-apply', '0.12.0', 'false', 'false');
    task();
    const args = runArgs()!;
    expect(args.slice(-3)).toEqual(['apply', 'v0.12.0', '--no-wait-convert']);
    expect(args).not.toContain('--include-recording');
  });

  it('真偽値でない選択（文字列の"true"、1、空）は、実行役を起動せずにupdate_invalid', () => {
    for (const [include, wait] of [
      ['"true"', 'true'],
      ['1', 'true'],
      ['', 'true'],
      ['True', 'true'],
      ['true', '"false"'],
      ['true', ''],
    ] as const) {
      rmSync(d, { recursive: true, force: true });
      mkdirSync(d);
      writeFileSync(join(d, 'mount.out'), '/srv/app/deploy\n');
      claim(8, 'update-apply', '0.12.0', include, wait);
      const r = task();
      expect(failedWith(r.sqls), `${include} ${wait}`).toMatchObject({
        reason: 'update_invalid',
        id: '8',
      });
      expect(runArgs(), `${include} ${wait}`).toBeNull();
    }
  });

  it('バージョンの形が違えば、実行役を起動せずにupdate_invalid', () => {
    for (const version of [
      'v0.12.0',
      '0.12',
      '0.12.0-rc.1',
      '0.12.0;rm',
      '../0.1.2',
      '',
      '1.2.3 4',
    ]) {
      rmSync(d, { recursive: true, force: true });
      mkdirSync(d);
      claim(9, 'update-plan', version);
      const r = task();
      expect(failedWith(r.sqls), version).toMatchObject({ reason: 'update_invalid' });
      expect(runArgs(), version).toBeNull();
    }
  });

  it('実行役が動作している間は、取得しない（同時に1件のみ）', () => {
    writeFileSync(join(d, 'updater.state'), 'running\n');
    claim(10, 'update-apply', '0.12.0', 'false', 'true');
    const r = task();
    expect(r.sqls.some((s) => s.sql.includes('RETURNING id'))).toBe(false);
    expect(runArgs()).toBeNull();
  });

  it('前の終わった実行役は、起動の前に削除する', () => {
    writeFileSync(join(d, 'updater.state'), 'exited\n');
    claim(11, 'update-plan', '0.12.0');
    task();
    expect(readFileSync(join(d, 'rm.log'), 'utf8')).toContain('rm -f mirune-updater');
    expect(runArgs()).not.toBeNull();
  });

  it('起動に失敗したら、update_unavailable', () => {
    writeFileSync(join(d, 'run.rc'), '125');
    claim(12, 'update-plan', '0.12.0');
    const r = task();
    expect(failedWith(r.sqls)).toMatchObject({ reason: 'update_unavailable', id: '12' });
  });

  it('deployの場所を読み取れなければ、update_unavailable', () => {
    rmSync(join(d, 'mount.out'));
    claim(13, 'update-plan', '0.12.0');
    const r = task();
    expect(failedWith(r.sqls)).toMatchObject({ reason: 'update_unavailable' });
    expect(runArgs()).toBeNull();
  });

  it('復元（update-rollback）は、restoreDatabaseがJSONの真偽値のtrueのときのみ--restore-databaseを渡す。バージョンは渡さない', () => {
    claim(14, 'update-rollback', '0.11.0', '', '', 'true');
    let r = task();
    expect(runArgs()!.slice(-2)).toEqual(['rollback', '--restore-database']);
    expect(runArgs()!.join(' ')).not.toContain('0.11.0');
    expect(r.out).toContain('作業14（update-rollback、データベース：復元する）');

    rmSync(join(d, 'run.args'));
    // 戻す先のバージョンは記録から決めるので、行のバージョンの形は問わない
    claim(15, 'update-rollback', '', '', '', 'false');
    r = task();
    expect(runArgs()!.slice(-2)).toEqual(['rollback', '--keep-database']);
    expect(failedWith(r.sqls)).toBeUndefined();
  });

  it('復元は、waitConvertがJSONのfalseのときのみ--no-wait-convertを足す。ない行（以前のweb）は待機する', () => {
    claim(17, 'update-rollback', '', '', 'false', 'false');
    let r = task();
    expect(runArgs()!.slice(-3)).toEqual(['rollback', '--keep-database', '--no-wait-convert']);
    expect(failedWith(r.sqls)).toBeUndefined();
    for (const wait of ['true', '']) {
      rmSync(join(d, 'run.args'));
      claim(18, 'update-rollback', '', '', wait, 'true');
      r = task();
      expect(runArgs()!.slice(-2), wait).toEqual(['rollback', '--restore-database']);
    }
    rmSync(join(d, 'run.args'));
    claim(19, 'update-rollback', '', '', '"false"', 'false');
    r = task();
    expect(failedWith(r.sqls)).toMatchObject({ reason: 'update_invalid', id: '19' });
    expect(runArgs()).toBeNull();
  });

  it('復元のrestoreDatabaseが真偽値でなければ（文字列の"true"、1、空）、実行役を起動せずにupdate_invalid', () => {
    for (const restore of ['"true"', '1', '', 'True', 'null']) {
      rmSync(d, { recursive: true, force: true });
      mkdirSync(d);
      writeFileSync(join(d, 'mount.out'), '/srv/app/deploy\n');
      claim(16, 'update-rollback', '0.11.0', '', '', restore);
      const r = task();
      expect(failedWith(r.sqls), restore).toMatchObject({ reason: 'update_invalid', id: '16' });
      expect(runArgs(), restore).toBeNull();
    }
  });

  it('20分進んでいないrunningの行は、実行役が動作していなければupdate_interrupted（終了コードとログの末尾を入れる）', () => {
    writeFileSync(join(d, 'stale.out'), '3\n4\n');
    // 3の実行役は動作中（データベースに書けないだけ）、4は終わって残っている
    writeFileSync(join(d, 'running-task.out'), '');
    writeFileSync(join(d, 'any-task.out'), 'c4\n');
    writeFileSync(join(d, 'exit.code'), '1\n');
    const docker = readFileSync(join(bin, 'docker'), 'utf8').replace(
      '*mirune.update-task=*status=running*) [ ! -f "$D/running-task.out" ] || cat "$D/running-task.out" ;;',
      '*mirune.update-task=3*status=running*) echo c3 ;;\n      *mirune.update-task=*status=running*) ;;',
    );
    writeFileSync(join(bin, 'docker'), docker);
    const r = task({ UPDATE_STALE_AFTER: '1200' });
    const interrupted = r.sqls.filter((s) => s.sql.includes('update_interrupted'));
    expect(interrupted).toHaveLength(1);
    expect(interrupted[0]!.vars).toMatchObject({ id: '4', code: '1', stale: '1200' });
    expect(interrupted[0]!.vars.tail).toContain('最後のログ');
  });

  it('postgresが見つからなければ何もしない', () => {
    writeFileSync(join(d, 'no-pg'), '');
    claim(15, 'update-plan', '0.12.0');
    const r = task();
    expect(r.status).toBe(0);
    expect(r.sqls).toHaveLength(0);
  });
});

/* ---------- update-run.sh ---------- */

/**
 * ホストの名前空間に入るコマンドの作り物。引数を nsenter.args、標準入力を nsenter.stdin に残し、
 * behavior.sh（self-update.sh の代わり）を実行する。behavior.sh は fd 3 に進み具合を書ける
 */
function fakeNsenter(behavior: string) {
  writeFileSync(join(root, 'behavior.sh'), behavior);
  tool(
    'fake-nsenter',
    `printf '%s\\n' "$@" >'${join(root, 'nsenter.args')}'
cat >'${join(root, 'nsenter.stdin')}'
. '${join(root, 'behavior.sh')}'`,
  );
}

function run(args: string[], opts: { input?: string; env?: Record<string, string> } = {}) {
  const mount = join(root, 'mount');
  mkdirSync(mount, { recursive: true });
  const r = spawnSync(testShell(), [updateRun, ...args], {
    encoding: 'utf8',
    input: opts.input ?? '',
    env: {
      PATH: bin,
      UPDATE_TASK_ID: '21',
      UPDATE_HOST_DEPLOY: '/srv/app/deploy',
      UPDATE_DEPLOY_MOUNT: mount,
      UPDATE_NSENTER: join(bin, 'fake-nsenter'),
      UPDATE_POLL: '1',
      UPDATE_TOUCH: '30',
      ...opts.env,
    },
  });
  const all = sqls();
  const result = all.filter((s) => s.sql.includes("status = :'st'")).at(-1)?.vars;
  const progress = all
    .filter((s) => s.sql.includes("progress = :'p'"))
    .map((s) => JSON.parse(s.vars.p ?? 'null') as Record<string, unknown>);
  const nsArgs = existsSync(join(root, 'nsenter.args'))
    ? readFileSync(join(root, 'nsenter.args'), 'utf8').trim().split('\n')
    : null;
  return { status: r.status, out: r.stdout, err: r.stderr, result, progress, nsArgs, mount };
}

const PROGRESS_OK = `
printf '%s\\n' '{"step":"fetch","state":"running","label":"リリースの確認と取得"}' >&3
printf '%s\\n' '{"step":"build","state":"running","label":"イメージの作成"}' >&3
printf '%s\\n' '{"step":"build","state":"done","label":"イメージの作成"}' >&3
printf '%s\\n' '{"step":"verify","state":"warning","label":"全録：8局のうち7局のみが録画中です。"}' >&3
echo '更新が完了しました。'
printf '%s\\n' '{"step":"end","state":"warning","code":2,"lastStep":"verify"}' >&3
exit 2
`;

describe('update-run.sh', () => {
  it('ホストのself-update.shを、標準入力を/dev/nullにして実行する（yesを流しても届かない）', () => {
    fakeNsenter(PROGRESS_OK);
    const r = run(['apply', 'v0.12.0'], { input: 'yes\nyes\nyes\n' });
    expect(r.status, r.err).toBe(0);
    expect(readFileSync(join(root, 'nsenter.stdin'), 'utf8')).toBe('');
    expect(r.nsArgs).toEqual([
      'env',
      '-i',
      'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      'HOME=/root',
      'UPDATE_PROGRESS_FD=3',
      'sh',
      '/srv/app/deploy/update/self-update.sh',
      '--yes',
      '--to',
      'v0.12.0',
    ]);
    expect(r.nsArgs).not.toContain('--include-recording');
  });

  it('全録の再作成は、--include-recordingを受け取ったときのみ渡す', () => {
    fakeNsenter('exit 0');
    let r = run(['apply', 'v0.12.0', '--include-recording', '--no-wait-convert']);
    expect(r.nsArgs!.slice(-4)).toEqual([
      '--to',
      'v0.12.0',
      '--include-recording',
      '--no-wait-convert',
    ]);
    r = run(['apply', 'v0.12.0', '--yes-recording']);
    expect(r.status).toBe(1);
    r = run(['plan', 'v0.12.0', '--include-recording']);
    expect(r.status).toBe(1);
  });

  it('知らない作業と、形の違うバージョンは実行せず、update_invalidを書く', () => {
    fakeNsenter('exit 0');
    for (const args of [
      ['rollback', 'v0.11.0'],
      ['rollback'],
      ['rollback', '--restore-database', '--keep-database'],
      ['rollback', '--include-recording'],
      ['rollback', '--no-wait-convert'],
      ['rollback', '--keep-database', '--include-recording'],
      ['rollback', '--keep-database', '--no-wait-convert', '--no-wait-convert'],
      ['apply', '0.12.0'],
      ['apply', 'v0.12.0;x'],
      ['apply'],
    ]) {
      rmSync(join(root, 'nsenter.args'), { force: true });
      rmSync(d, { recursive: true, force: true });
      mkdirSync(d);
      const r = run(args);
      expect(r.status, args.join(' ')).toBe(1);
      expect(r.nsArgs, args.join(' ')).toBeNull();
      const invalid = sqls().find((s) => s.sql.includes("'update_invalid'"));
      expect(invalid?.vars.id, args.join(' ')).toBe('21');
    }
  });

  it('進み具合を段の一覧にして書き、結果に警告とログの末尾を入れる', () => {
    fakeNsenter(PROGRESS_OK);
    const r = run(['apply', 'v0.12.0']);
    const last = r.progress.at(-1)!;
    expect(last).toMatchObject({
      phase: 'running',
      toVersion: '0.12.0',
      webDownSince: null,
      warningCount: 1,
      steps: [
        { key: 'fetch', state: 'done' },
        { key: 'build', state: 'done' },
      ],
    });
    expect(r.result).toMatchObject({
      st: 'done',
      kind: 'update-apply',
      outcome: 'warning',
      code: '2',
      last: 'verify',
      pending: 'false',
      extra: '{}',
    });
    expect(JSON.parse(r.result!.warns!)).toEqual(['全録：8局のうち7局のみが録画中です。']);
    expect(r.result!.tail).toContain('更新が完了しました。');
    expect(readFileSync(join(r.mount, '.update-state', 'last-update.log'), 'utf8')).toContain(
      '更新が完了しました。',
    );
  });

  it('本体の再作成が始まったら、phaseをrestartingにして時刻を残す', () => {
    fakeNsenter(`
printf '%s\\n' '{"step":"recreate","state":"running","label":"本体の再作成"}' >&3
sleep 2
exit 0`);
    const r = run(['apply', 'v0.12.0']);
    const restarting = r.progress.find((p) => p.phase === 'restarting');
    expect(restarting?.webDownSince).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(r.result).toMatchObject({ st: 'done', outcome: 'done' });
  });

  it('全録の変更を再作成しなかったときは、recordingPendingをtrueにする', () => {
    fakeNsenter(`
mkdir -p "$UPDATE_DEPLOY_MOUNT/.update-state"
printf 'code=0\\nstep=cleanup\\nchanged=1\\nrecording_recreated=0\\nrecording_pending=1\\n' >"$UPDATE_DEPLOY_MOUNT/.update-state/last-result"
exit 0`);
    const r = run(['apply', 'v0.12.0']);
    expect(r.result).toMatchObject({ pending: 'true', recreated: 'false' });
  });

  it('失敗したら、最後のエラーの文を説明にしてfailed', () => {
    fakeNsenter(`
printf '%s\\n' '{"step":"fetch","state":"running","label":"取得"}' >&3
echo 'エラー：リリースv0.12.0が見つかりません。' >&2
printf '%s\\n' '{"step":"fetch","state":"failed","label":"リリースv0.12.0が見つかりません。"}' >&3
exit 1`);
    const r = run(['apply', 'v0.12.0']);
    expect(r.result).toMatchObject({
      st: 'failed',
      outcome: 'failed',
      reason: 'update_failed',
      err: 'リリースv0.12.0が見つかりません。',
      code: '1',
      last: 'fetch',
    });
    expect(r.progress.at(-1)!.steps).toEqual([{ key: 'fetch', state: 'failed' }]);
  });

  it('見込みは、標準出力のJSONを結果のplanに入れ、ログは別のファイルにする', () => {
    fakeNsenter(`
echo '見込みの作成' >&2
echo '{"current":"0.11.0","target":"0.12.0"}'
exit 0`);
    const r = run(['plan', 'v0.12.0']);
    expect(r.nsArgs!.slice(-3)).toEqual(['--plan', '--to', 'v0.12.0']);
    expect(r.result).toMatchObject({
      st: 'done',
      kind: 'update-plan',
      extra: '{"plan":{"current":"0.11.0","target":"0.12.0"}}',
    });
    expect(readFileSync(join(r.mount, '.update-state', 'last-plan.log'), 'utf8')).toContain(
      '見込みの作成',
    );
    expect(existsSync(join(r.mount, '.update-state', 'last-update.log'))).toBe(false);
  });

  it('見込みの出力がJSONでなければfailed', () => {
    fakeNsenter('echo oops; exit 0');
    const r = run(['plan', 'v0.12.0']);
    expect(r.result).toMatchObject({ st: 'failed', outcome: 'failed', extra: '{}' });
  });

  it('変換の完了の待機の間は、残りの目安を進み具合に書き、「待機せずに続行する」の依頼で印を置く', () => {
    fakeNsenter(`
printf '%s\\n' '{"step":"convert-wait","state":"running","label":"変換の完了の待機"}' >&3
printf '%s\\n' '{"step":"convert-wait","state":"waiting","active":2,"etaSec":1500}' >&3
i=0
while [ ! -f "$UPDATE_DEPLOY_MOUNT/.update-state/skip-convert-wait" ] && [ "$i" -lt 15 ]; do sleep 1; i=$((i + 1)); done
[ -f "$UPDATE_DEPLOY_MOUNT/.update-state/skip-convert-wait" ] && echo 'SKIP-SEEN'
printf '%s\\n' '{"step":"recreate","state":"running","label":"本体の再作成"}' >&3
exit 0`);
    writeFileSync(join(d, 'skip.out'), 't\n');
    const r = run(['apply', 'v0.12.0'], { env: { UPDATE_SKIP_POLL: '1' } });
    expect(r.status, r.err).toBe(0);
    expect(
      r.progress.some((p) => JSON.stringify(p.convertWait) === '{"active":2,"etaSec":1500}'),
    ).toBe(true);
    // 待機の段が終われば、目安は消す
    expect(r.progress.at(-1)!.convertWait).toBeNull();
    expect(readFileSync(join(r.mount, '.update-state', 'last-update.log'), 'utf8')).toContain(
      'SKIP-SEEN',
    );
  });

  it('依頼がなければ、待機の印を置かない。待機の段でなければ、依頼を読まない', () => {
    fakeNsenter(`
printf '%s\\n' '{"step":"build","state":"running","label":"イメージの作成"}' >&3
sleep 2
[ -f "$UPDATE_DEPLOY_MOUNT/.update-state/skip-convert-wait" ] && echo 'SKIP-SEEN'
exit 0`);
    writeFileSync(join(d, 'skip.out'), 't\n');
    const r = run(['apply', 'v0.12.0'], { env: { UPDATE_SKIP_POLL: '1' } });
    expect(r.status, r.err).toBe(0);
    expect(sqls().some((x) => x.sql.includes('skipConvertWait'))).toBe(false);
    expect(readFileSync(join(r.mount, '.update-state', 'last-update.log'), 'utf8')).not.toContain(
      'SKIP-SEEN',
    );
  });

  it('長い段の間も、updated_atを進める', () => {
    fakeNsenter('sleep 3; exit 0');
    const r = run(['apply', 'v0.12.0'], { env: { UPDATE_TOUCH: '1' } });
    // 開始、1秒ごと、終わり
    expect(r.progress.length).toBeGreaterThanOrEqual(3);
  });
});

describe('update-run.sh の復元', () => {
  it('ホストのself-update.sh --rollback --yesに、データベースの選択を1つだけ渡す。標準入力は/dev/null', () => {
    fakeNsenter('exit 0');
    let r = run(['rollback', '--restore-database'], { input: 'yes\n' });
    expect(r.status, r.err).toBe(0);
    expect(readFileSync(join(root, 'nsenter.stdin'), 'utf8')).toBe('');
    expect(r.nsArgs!.slice(-4)).toEqual([
      '/srv/app/deploy/update/self-update.sh',
      '--rollback',
      '--yes',
      '--restore-database',
    ]);
    expect(r.nsArgs).not.toContain('--include-recording');
    expect(r.result).toMatchObject({ kind: 'update-rollback', st: 'done' });
    r = run(['rollback', '--keep-database']);
    expect(r.nsArgs!.at(-1)).toBe('--keep-database');
    r = run(['rollback', '--keep-database', '--no-wait-convert']);
    expect(r.nsArgs!.slice(-2)).toEqual(['--keep-database', '--no-wait-convert']);
    expect(existsSync(join(r.mount, '.update-state', 'last-rollback.log'))).toBe(true);
  });

  it('進み具合の戻す先は記録のバージョン。データベースの復元の間はrestarting', () => {
    fakeNsenter(`
printf '%s\\n' '{"step":"db-restore","state":"running","label":"データベースの復元"}' >&3
sleep 2
exit 0`);
    const mount = join(root, 'mount', '.update-state');
    mkdirSync(mount, { recursive: true });
    writeFileSync(join(mount, 'previous-release'), 'version=0.11.0\nsource=git:abc1234\n');
    const r = run(['rollback', '--restore-database']);
    const restarting = r.progress.find((p) => p.phase === 'restarting');
    expect(restarting?.toVersion).toBe('0.11.0');
    expect(restarting?.webDownSince).toMatch(/Z$/);
  });

  it('復元の結果（last-rollback）を結果に入れ、データベースを戻したら作業の行を作り直し、ほかの実行中の更新を中断にする', () => {
    fakeNsenter(`
mkdir -p "$UPDATE_DEPLOY_MOUNT/.update-state"
printf 'auto=0\\ncode=0\\nversion=0.11.0\\ndatabase_restored=1\\n' >"$UPDATE_DEPLOY_MOUNT/.update-state/last-rollback"
exit 0`);
    // 最初に読む作業の行（params、created_by、created_at）
    const docker = readFileSync(join(bin, 'docker'), 'utf8').replace(
      'if grep -q \'RETURNING id\' "$D/psql-$n.sql"; then',
      `if grep -q '^SELECT params::text' "$D/psql-$n.sql"; then
      printf '%s\\037%s\\037%s\\n' '{"restoreDatabase": true}' 3 '2026-12-31 00:00:00+00'
    elif grep -q 'RETURNING id' "$D/psql-$n.sql"; then`,
    );
    writeFileSync(join(bin, 'docker'), docker);
    const r = run(['rollback', '--restore-database']);
    expect(r.result).toMatchObject({
      rolledback: 'true',
      rollbackto: '0.11.0',
      dbrestored: 'true',
      rowkind: 'update-rollback',
      rowparams: '{"restoreDatabase": true}',
      rowby: '3',
    });
    const final = sqls()
      .filter((s) => s.sql.includes("status = :'st'"))
      .at(-1)!.sql;
    expect(final).toMatch(
      /INSERT INTO setup_tasks[\s\S]*OVERRIDING SYSTEM VALUE[\s\S]*ON CONFLICT \(id\) DO NOTHING/,
    );
    expect(final).toMatch(
      /WHERE id <> :id AND kind IN \('update-plan', 'update-apply', 'update-rollback'\) AND status IN \('queued', 'running'\)/,
    );
    // ほかの作業（初期設定の作業など）の待ち・実行中の行も、キューを空にしたので失敗にする
    expect(final).toMatch(
      /WHERE kind NOT IN \('update-plan', 'update-apply', 'update-rollback'\) AND status IN \('queued', 'running'\)/,
    );
  });

  it('データベースを戻さなかったときは、ほかの行に触れない。前回の結果は消してから実行する', () => {
    const st = join(root, 'mount', '.update-state');
    mkdirSync(st, { recursive: true });
    writeFileSync(
      join(st, 'last-rollback'),
      'auto=1\ncode=0\nversion=0.10.0\ndatabase_restored=1\n',
    );
    fakeNsenter('exit 0');
    const r = run(['rollback', '--keep-database']);
    expect(r.result).toMatchObject({ rolledback: 'false', dbrestored: 'false' });
    const final = sqls()
      .filter((s) => s.sql.includes("status = :'st'"))
      .at(-1)!.sql;
    expect(final).not.toContain('id <> :id');
  });

  it('更新がwebの応答しないために自動で復元したときも、結果に残す', () => {
    fakeNsenter(`
mkdir -p "$UPDATE_DEPLOY_MOUNT/.update-state"
printf 'auto=1\\ncode=0\\nversion=0.11.0\\ndatabase_restored=0\\n' >"$UPDATE_DEPLOY_MOUNT/.update-state/last-rollback"
exit 1`);
    const r = run(['apply', 'v0.12.0']);
    expect(r.result).toMatchObject({ st: 'failed', rolledback: 'true', rollbackto: '0.11.0' });
  });
});
