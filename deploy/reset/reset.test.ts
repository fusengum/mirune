import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/*
 * 初期化コマンド（reset.sh）の流れ。本物のdockerは使わず、差し替えのdocker・hostname・df・curlで確かめる。
 * 差し替えのdockerは、呼ばれた引数をcalls.logに残し、fake/ の下のファイルの内容と終了コードを返す。
 * 確かめるのは、段の順番、使ってはいけないコマンド、確認の分岐、途中で止まったときの案内（docs/design/reset.md §5.2）。
 */

const here = dirname(fileURLToPath(import.meta.url));
const resetSh = join(here, 'reset.sh');

const FAKE_DOCKER = `#!/bin/sh
F="$FAKE"
echo "docker $*" >> "$F/calls.log"
rc_of() { if [ -f "$F/$1" ]; then cat "$F/$1"; else echo "\${2-0}"; fi; }
cmd=$1; shift
case "$cmd" in
  info) exit 0 ;;
  image) [ -f "$F/no-image" ] && exit 1 || exit 0 ;;
  inspect) echo true ;;
  compose)
    if [ "\${1-}" = "--profile" ]; then shift 2; fi
    sub=$1; shift
    case "$sub" in
      config)
        case "\${1-}" in
          --services) cat "$F/services" ;;
          reset) cat "$F/reset-config.yml" ;;
        esac ;;
      ps)
        case "$*" in
          *"--status running postgres"*) [ -f "$F/no-postgres" ] || echo cid-postgres ;;
          *"--status running redis"*) echo cid-redis ;;
          *) for a; do svc=$a; done; [ ! -f "$F/has-$svc" ] || echo "cid-$svc" ;;
        esac ;;
      stop) exit "$(rc_of stop-rc)" ;;
      start) exit "$(rc_of start-rc)" ;;
      up)
        # 名指しされたサービスのコンテナができる
        for a; do case "$a" in -*) ;; *) : > "$F/has-$a" ;; esac; done
        exit "$(rc_of up-rc)" ;;
      logs) cat "$F/mirakc-logs" 2>/dev/null || true ;;
      run)
        case "$*" in
          *" reset admin reset plan"*) [ -f "$F/plan-rc" ] && exit "$(cat "$F/plan-rc")"; cat "$F/plan.json" ;;
          *" reset admin reset files"*) echo "files-out"; exit "$(rc_of files-rc)" ;;
          *" reset admin reset db"*) echo "db-out"; exit "$(rc_of db-rc)" ;;
          *" reset admin reset redis"*) echo "redis-out"; exit "$(rc_of redis-rc)" ;;
          *" reset admin reset verify"*) echo "verify-out"; exit "$(rc_of verify-rc)" ;;
          *"admin admin backup now"*) echo "backup-out"; exit "$(rc_of backup-rc)" ;;
        esac ;;
    esac ;;
esac
exit 0
`;

const FAKE_HOSTNAME = `#!/bin/sh
cat "$FAKE/hostname"
`;

const FAKE_DF = `#!/bin/sh
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
echo "/dev/fake 1000000000 1000 $(cat "$FAKE/df-avail") 1% /"
`;

const FAKE_CURL = `#!/bin/sh
[ -f "$FAKE/no-web" ] && exit 22 || exit 0
`;

const HOST = 'rec-server';

let root: string;
let fake: string;
let deploy: string;

const put = (name: string, text: string) => {
  writeFileSync(join(fake, name), text);
};
const calls = () =>
  readFileSync(join(fake, 'calls.log'), 'utf8')
    .split('\n')
    .filter((l) => l !== '');
const called = (re: RegExp) => calls().some((l) => re.test(l));
const indexOf = (re: RegExp) => calls().findIndex((l) => re.test(l));

/** reset plan --jsonの出力（管理コマンドと同じ形：字下げ2桁、1項目1行、linesは1要素1行） */
function planJson(kept: number, users = 3): string {
  return JSON.stringify(
    {
      programs: 100,
      keptPrograms: kept,
      users,
      unmatchedCount: 0,
      lines: [
        '  番組の記録            100件（録画のある番組90件）',
        `  残した番組            ${kept}件（DRのコピー0本0 B）`,
        '  利用者                3人（残ります。管理者1人）',
      ],
    },
    null,
    2,
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mirune-reset-'));
  fake = join(root, 'fake');
  deploy = join(root, 'deploy');
  const bin = join(root, 'bin');
  mkdirSync(fake, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(deploy, 'reset'), { recursive: true });
  mkdirSync(join(root, 'ring'), { recursive: true });
  mkdirSync(join(root, 'archive'), { recursive: true });
  writeFileSync(join(deploy, 'compose.yml'), 'name: mirune\n');
  for (const [name, text] of [
    ['docker', FAKE_DOCKER],
    ['hostname', FAKE_HOSTNAME],
    ['df', FAKE_DF],
    ['curl', FAKE_CURL],
  ] as const) {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }

  put('calls.log', '');
  put('hostname', `${HOST}\n`);
  put('df-avail', '1200000000\n');
  put('services', 'postgres\nredis\ndb-migrate\nweb\nworker\nmirakc-b\n');
  put(
    'reset-config.yml',
    [
      'services:',
      '  reset:',
      '    image: mirune-worker:cpu',
      '    volumes:',
      '      - type: bind',
      `        source: ${join(root, 'ring')}`,
      '        target: /srv/mirune/ring',
      '      - type: bind',
      `        source: ${join(root, 'archive')}`,
      '        target: /srv/mirune/archive',
      '',
    ].join('\n'),
  );
  put('plan.json', planJson(0));
  put(
    'mirakc-logs',
    'mirune-entrypoint: 設定を待っている（/var/lib/mirakc/next に置いてreloadを作成する）\n',
  );
  // 全録・画面・変換のコンテナは作られている
  for (const s of ['web', 'worker', 'mirakc-a', 'mirakc-b']) put(`has-${s}`, '');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function envFor(extra: Record<string, string> = {}): Record<string, string> {
  return {
    // 本物のdockerやtailscaleを見つけないよう、差し替えのbinとシステムの標準の場所だけ
    PATH: `${join(root, 'bin')}:/usr/bin:/bin`,
    FAKE: fake,
    DEPLOY_DIR: deploy,
    RESET_WEB_WAIT: '0',
    ...extra,
  };
}

function run(args: string[] = [], input = '', extra: Record<string, string> = {}) {
  const r = spawnSync('sh', [resetSh, ...args], { encoding: 'utf8', input, env: envFor(extra) });
  return { status: r.status, out: r.stdout + r.stderr };
}

/** どの流れでも、録画を巻き込むコマンドは呼ばれない */
function expectSafeCalls() {
  for (const line of calls()) {
    expect(line, line).not.toMatch(/ down( |$)/);
    expect(line, line).not.toMatch(/ rm( |$)/);
    expect(line, line).not.toMatch(/(^| )-v( |$)/);
    expect(line, line).not.toMatch(/--volumes/);
    // 引数なしのup / stop / start（すべてのサービスが対象になる）
    expect(line, line).not.toMatch(/docker compose( --profile \*)? (up|stop|start|restart)( -d)?$/);
    expect(line, line).not.toMatch(/ (up|stop|start|restart)( -d)? --no-deps$/);
    // 全録は名指しのときだけ
    if (/ (stop|start|up)\b/.test(line) && line.includes('mirakc-a')) {
      expect(line).toMatch(/--profile \*/);
    }
  }
  for (const line of calls().filter((l) => l.includes(' up '))) {
    expect(line).toContain('--no-deps');
  }
}

describe('対話で正しいホスト名を入力したとき', () => {
  it('一覧 → 停止 → 全録の停止 → バックアップ → 削除 → 初期化 → 起動 → 確認の順に流し、録画を巻き込むコマンドは呼ばない', () => {
    const r = run([], `${HOST}\n`);
    expect(r.status).toBe(0);
    expect(r.out).toContain(`== 初期化で削除されるもの（このマシン：${HOST}）`);
    expect(r.out).toContain('番組の記録            100件');
    expect(r.out).toContain('この操作は取り消しできません');
    expect(r.out).toContain(`続けるには、このマシンの名前をそのまま入力してください：${HOST}`);
    expect(r.out).toContain(
      '全録を停止しました。初期設定ウィザードで全録を開始するまで、録画は行われません。',
    );
    expect(r.out).toContain('初期化が完了しました');
    expect(r.out).toContain('初期設定ウィザードが表示されます（開いた人が誰でも進められます）');
    expect(r.out).toContain('report recording --from');
    expect(r.out).toContain('設定の反映待ちです');
    expect(r.out).toContain('空き容量（全録の録画先）：1.2 TB → 1.2 TB');

    const order = [
      /run --rm --no-deps -T reset admin reset plan --json$/,
      /^docker compose stop web worker$/,
      /^docker compose --profile \* stop mirakc-a mirakc-b$/,
      /run --rm --no-deps -T admin admin backup now --label before-reset$/,
      /run --rm --no-deps -T reset admin reset files --yes-delete-all-recordings$/,
      /run --rm --no-deps -T reset admin reset db --yes-delete-all-recordings$/,
      /run --rm --no-deps -T reset admin reset redis --yes-delete-all-recordings$/,
      /^docker compose start web worker$/,
      /^docker compose --profile \* start mirakc-a mirakc-b$/,
      /run --rm --no-deps -T reset admin reset verify --expect-users 3$/,
    ].map((re) => indexOf(re));
    expect(
      order.every((i) => i >= 0),
      JSON.stringify(order),
    ).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expectSafeCalls();
    expect(called(/ up /)).toBe(false);
  });

  it('前後に空白や改行があっても一致とみなす', () => {
    expect(run([], `  ${HOST}  \r\n`).status).toBe(0);
  });

  it('--purge-backupsは一覧とファイルの削除の両方に渡す', () => {
    const r = run(['--purge-backups'], `${HOST}\n`);
    expect(r.status).toBe(0);
    expect(called(/reset admin reset plan --json --purge-backups$/)).toBe(true);
    expect(called(/reset admin reset files --yes-delete-all-recordings --purge-backups$/)).toBe(
      true,
    );
  });

  it('--no-backupならバックアップを取らない', () => {
    const r = run(['--no-backup'], `${HOST}\n`);
    expect(r.status).toBe(0);
    expect(r.out).toContain('--no-backupが指定されているため、バックアップを作成しません');
    expect(called(/backup now/)).toBe(false);
    expect(called(/reset admin reset files/)).toBe(true);
  });
});

describe('確認に合わなかったとき（何も変えない）', () => {
  const nothingChanged = () => {
    expect(called(/ (stop|start|up) /)).toBe(false);
    expect(called(/backup now/)).toBe(false);
    expect(called(/reset admin reset (files|db|redis)/)).toBe(false);
  };

  it.each([
    ['別のホスト名', 'other-host\n'],
    ['空の入力', '\n'],
    ['何も入力しない（入力が閉じている）', ''],
    ['yes', 'yes\n'],
    ['ホスト名の一部', 'rec\n'],
  ])('%s：一覧のあと何も呼ばれず、終了コード1', (_name, input) => {
    const r = run([], input);
    expect(r.status).toBe(1);
    expect(r.out).toContain('一致しませんでした');
    expect(r.out).toContain('何も変更せずに終了します');
    expect(called(/reset admin reset plan/)).toBe(true);
    nothingChanged();
  });

  it('非対話で --yes-delete-all-recordingsのみ（--hostがない）は停止する', () => {
    const r = run(['--yes-delete-all-recordings']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('--host');
    nothingChanged();
  });

  it('--hostがこのマシンの名前と違えば停止する', () => {
    const r = run(['--yes-delete-all-recordings', '--host', 'other-host']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('一致しません');
    nothingChanged();
  });

  it('残した番組があるのに --delete-kept-programsがなければ停止し、そろえば進む', () => {
    put('plan.json', planJson(7));
    const stopped = run(['--yes-delete-all-recordings', '--host', HOST]);
    expect(stopped.status).toBe(1);
    expect(stopped.out).toContain('残した番組が7件あります');
    expect(stopped.out).toContain('--delete-kept-programs');
    nothingChanged();

    const ok = run(['--yes-delete-all-recordings', '--host', HOST, '--delete-kept-programs']);
    expect(ok.status).toBe(0);
    expect(called(/reset admin reset files/)).toBe(true);
    expectSafeCalls();
  });

  it('残した番組がなければ --yes-delete-all-recordingsと --hostのみで進む（入力は読まない）', () => {
    const r = run(['--yes-delete-all-recordings', '--host', HOST]);
    expect(r.status).toBe(0);
    expect(r.out).not.toContain('続けるには');
    expect(called(/reset admin reset db/)).toBe(true);
  });

  it('対話でも、残した番組は一覧に出る（名前を打つことが確認）', () => {
    put('plan.json', planJson(2));
    const r = run([], `${HOST}\n`);
    expect(r.status).toBe(0);
    expect(r.out).toContain('残した番組            2件');
  });
});

describe('--dry-run', () => {
  it('一覧のみを出して終わる。停止も入力も削除もしない', () => {
    const r = run(['--dry-run']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('番組の記録            100件');
    expect(r.out).toContain('--dry-runのため、ここで終了します。何も変更していません');
    expect(r.out).not.toContain('続けるには');
    expect(calls().filter((l) => l.includes(' run '))).toHaveLength(1);
    expect(called(/ (stop|start|up) /)).toBe(false);
  });
});

describe('本番を守る印（deploy/.no-reset）', () => {
  it('あれば、一覧も出さず、dockerを何も呼ばずに停止する。--dry-runでも同じ', () => {
    writeFileSync(join(deploy, '.no-reset'), '');
    for (const args of [[], ['--dry-run'], ['--yes-delete-all-recordings', '--host', HOST]]) {
      const r = run(args, `${HOST}\n`);
      expect(r.status).toBe(1);
      expect(r.out).toContain('このマシンは初期化を禁止しています');
      expect(r.out).toContain('deploy/.no-reset');
    }
    expect(calls()).toEqual([]);
  });
});

describe('前提が不足しているとき', () => {
  it('postgresが動作していなければ、一覧を作成する前に停止する', () => {
    put('no-postgres', '');
    const r = run([], `${HOST}\n`);
    expect(r.status).toBe(1);
    expect(r.out).toContain('postgresが動作していません');
    expect(called(/reset admin reset plan/)).toBe(false);
  });

  it('workerのイメージがなければ停止する', () => {
    put('no-image', '');
    const r = run([], `${HOST}\n`);
    expect(r.status).toBe(1);
    expect(r.out).toContain('workerのイメージ');
    expect(called(/reset admin reset plan/)).toBe(false);
  });

  it('一覧を作れなければ停止する（何も変えない）', () => {
    put('plan-rc', '1');
    const r = run([], `${HOST}\n`);
    expect(r.status).toBe(1);
    expect(r.out).toContain('一覧を作成できませんでした');
    expect(called(/ stop /)).toBe(false);
  });

  it('知らないオプションは使い方を出して終了コード1', () => {
    const r = run(['--force']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('知らないオプション');
    expect(calls()).toEqual([]);
  });
});

describe('途中で停止したとき', () => {
  it('ファイルの削除が失敗：元に戻せない、同じコマンドをもう一度。起動（start）は呼ばない', () => {
    put('files-rc', '1');
    const r = run([], `${HOST}\n`);
    expect(r.status).toBe(1);
    expect(r.out).toContain('初期化を途中で中止しました');
    expect(r.out).toContain('録画と記録の削除を開始しているため、取り消しできません');
    expect(r.out).toContain('同じコマンドをもう一度実行して最後まで進めてください');
    expect(r.out).toContain('完了した手順：');
    expect(r.out).toContain('中止した手順：録画と記録のファイルの削除');
    expect(called(/reset admin reset (db|redis)/)).toBe(false);
    expect(called(/ start /)).toBe(false);
    expectSafeCalls();
  });

  it('DBの初期化が失敗：やはり元に戻せない', () => {
    put('db-rc', '1');
    const r = run([], `${HOST}\n`);
    expect(r.status).toBe(1);
    expect(r.out).toContain('取り消しできません');
    expect(called(/reset admin reset redis/)).toBe(false);
  });

  it('画面と変換の停止で失敗：まだ削除していない。startで元に戻せる', () => {
    put('stop-rc', '1');
    const r = run([], `${HOST}\n`);
    expect(r.status).toBe(1);
    expect(r.out).toContain('まだ何も削除していません');
    expect(r.out).toContain('docker compose start web worker');
    expect(r.out).toContain("docker compose --profile '*' start mirakc-a mirakc-b");
    expect(r.out).not.toContain('削除を開始しているため、取り消しできません');
    expect(called(/reset admin reset (files|db|redis)/)).toBe(false);
  });

  it('バックアップで失敗：まだ削除していない。--no-backupで飛ばせると案内し、削除に進まない', () => {
    put('backup-rc', '1');
    const r = run([], `${HOST}\n`);
    expect(r.status).toBe(1);
    expect(r.out).toContain('バックアップの作成に失敗しました');
    expect(r.out).toContain('--no-backup');
    expect(r.out).toContain('まだ何も削除していません');
    expect(r.out).toContain('docker compose start web worker');
    expect(called(/reset admin reset (files|db|redis)/)).toBe(false);
  });
});

describe('構成による違い', () => {
  it('mirakc-bがない構成：停止と起動の対象に入れない', () => {
    put('services', 'postgres\nredis\ndb-migrate\nweb\nworker\n');
    const r = run([], `${HOST}\n`);
    expect(r.status).toBe(0);
    expect(called(/mirakc-b/)).toBe(false);
    expect(called(/^docker compose --profile \* stop mirakc-a$/)).toBe(true);
    expect(called(/^docker compose --profile \* start mirakc-a$/)).toBe(true);
  });

  it('コンテナがまだないもの（インストール直後）は、startの代わりに名指しのup -d --no-deps', () => {
    rmSync(join(fake, 'has-mirakc-a'));
    rmSync(join(fake, 'has-web'));
    const r = run([], `${HOST}\n`);
    expect(r.status).toBe(0);
    expect(called(/^docker compose start worker$/)).toBe(true);
    expect(called(/^docker compose up -d --no-deps web$/)).toBe(true);
    expect(called(/^docker compose --profile \* start mirakc-b$/)).toBe(true);
    expect(called(/^docker compose --profile \* up -d --no-deps mirakc-a$/)).toBe(true);
    expectSafeCalls();
  });
});

describe('完了したが確認が必要な点があるとき', () => {
  it('形に合わず残したファイルがある（filesが4）：警告を出して最後まで進み、終了コード2', () => {
    put('files-rc', '4');
    const r = run([], `${HOST}\n`);
    expect(r.status).toBe(2);
    expect(r.out).toContain('警告：削除せずに残したファイルがあります');
    expect(r.out).toContain('確認が必要な点が1件あります');
    expect(called(/reset admin reset db/)).toBe(true);
    expect(called(/reset admin reset redis/)).toBe(true);
    expect(called(/ start web worker/)).toBe(true);
  });

  it('確認で外れがある（verifyが4）：終了コード2', () => {
    put('verify-rc', '4');
    const r = run([], `${HOST}\n`);
    expect(r.status).toBe(2);
    expect(r.out).toContain('初期の状態になっていない点があります');
  });

  it('画面が応答しなければ警告', () => {
    put('no-web', '');
    const r = run([], `${HOST}\n`);
    expect(r.status).toBe(2);
    expect(r.out).toContain('画面（web）が応答しません');
  });

  it('全録のログに「設定を待っている」がなくても動作していれば失敗にしない', () => {
    put('mirakc-logs', 'starting\n');
    const r = run([], `${HOST}\n`);
    expect(r.status).toBe(0);
    expect(r.out).toContain('全録のコンテナは動作しています');
  });
});

describe('--help', () => {
  it('使い方を出して終了コード0。dockerは呼ばない', () => {
    const r = run(['--help']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('--dry-run');
    expect(r.out).toContain('--yes-delete-all-recordings');
    expect(r.out).toContain('--delete-kept-programs');
    expect(r.out).toContain('--purge-backups');
    expect(calls()).toEqual([]);
  });
});
