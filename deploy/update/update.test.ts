import { spawn, spawnSync } from 'node:child_process';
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

/*
 * 更新コマンド（update.sh）の流れ。本物のdockerは使わず、差し替えのdockerとcurlで確かめる。
 * 差し替えのdockerは、呼ばれた引数をcalls.logに残し、fake/ の下のファイルの内容を返す。
 */

const here = dirname(fileURLToPath(import.meta.url));
const updateSh = join(here, 'update.sh');

const FAKE_DOCKER = `#!/bin/sh
F="$FAKE"
echo "docker $*" >> "$F/calls.log"
new_cid() { echo "cid-$(date +%s%N)-$$" > "$F/cid"; }
cmd=$1; shift
case "$cmd" in
  info)
    if [ "\${1-}" = "--format" ]; then
      case "$2" in
        *DockerRootDir*) [ -f "$F/docker-root" ] && cat "$F/docker-root" ;;
        *) cat "$F/live-restore" ;;
      esac
    fi ;;
  builder)
    # docker builder prune --help は、builder-helpの内容を返す（既定は新しいDocker）
    if [ "\${2-}" = "--help" ]; then
      if [ -f "$F/builder-help" ]; then cat "$F/builder-help"; else echo "      --max-used-space bytes   Maximum amount of disk space allowed"; fi
      exit 0
    fi
    # docker builder prune -f ...。呼ばれたときのBUILDX_CONFIGを残す
    echo "BUILDX_CONFIG=\${BUILDX_CONFIG-}" >> "$F/builder-env.log"
    [ -f "$F/fail-builder" ] && exit 1 || true ;;
  system)
    # docker system df --format ...。system-dfの内容（種類|大きさ|消せる大きさ）を返す
    [ -f "$F/system-df" ] && cat "$F/system-df" || true ;;
  ps)
    # docker ps -aq --filter label=com.docker.compose.project=...。Miruneのコンテナ（proj-で始まるID）
    [ -f "$F/project-containers" ] && cat "$F/project-containers" || true ;;
  inspect)
    # 複数のコンテナを引く呼び出し（Miruneのコンテナのイメージ）。project-imagesの内容を返す
    case "\${3-}" in
      proj-*)
        # サービスとイメージの対応（更新の前の状態の記録）。project-servicesの内容を返す
        case "$2" in *compose.service*) [ -f "$F/project-services" ] && cat "$F/project-services"; exit 0 ;; esac
        # 更新で作り直したあと（web-up）は、project-images-afterがあればそれを返す
        if [ -f "$F/web-up" ] && [ -f "$F/project-images-after" ]; then cat "$F/project-images-after"
        elif [ -f "$F/project-images" ]; then cat "$F/project-images"; fi
        exit 0 ;;
    esac
    # docker inspect --format <書式> <コンテナID>。workerのコンテナはworker-* のファイルから返す
    if [ -f "$F/worker-cid" ] && [ "$3" = "$(cat "$F/worker-cid")" ]; then
      case "$2" in
        *.Image*) [ -f "$F/worker-running-image" ] && cat "$F/worker-running-image" ;;
        *config-hash*) [ -f "$F/worker-running-hash" ] && cat "$F/worker-running-hash" ;;
        *State.Running*) [ -f "$F/not-running" ] && echo false || echo true ;;
      esac
    else
      case "$2" in
        *build-hash*) [ -f "$F/b-build-hash" ] && cat "$F/b-build-hash" ;;
        *.Mounts*) [ -f "$F/mount-source" ] && cat "$F/mount-source" ;;
        *State.Health*) [ -f "$F/b-healthy" ] && echo healthy ;;
        *.Image*) cat "$F/running-image" ;;
        *config-hash*) cat "$F/running-hash" ;;
        *State.Running*) [ -f "$F/not-running" ] && echo false || echo true ;;
      esac
    fi ;;
  rm)
    # 変換の完了の待機の管理コマンドのコンテナを停止する（待機中のときのみ、停止したことを残す）
    case "$*" in *mirune-convert-wait*) [ -f "$F/drain-active" ] && touch "$F/drain-killed" ;; esac
    true ;;
  port)
    # docker port <コンテナID> 3000/tcp。webを作り直す前と後で、別のファイルから返す
    if [ -f "$F/web-up" ]; then [ -f "$F/web-port-after" ] && cat "$F/web-port-after"
    else [ -f "$F/web-port-before" ] && cat "$F/web-port-before"; fi
    true ;;
  exec)
    case "$*" in
      *layout.tsv*)
        # チューナー別のmirakcの形なら、全録のコンテナの状態ディレクトリのチューナー別のmirakcの一覧（fake/layout）を返す
        [ -f "$F/layout" ] && cat "$F/layout" && exit 0
        exit 1 ;;
      # 全録のmirakcへの問い合わせ（コンテナの中のcurl）
      *api/timeshift*) [ -f "$F/timeshift.json" ] && cat "$F/timeshift.json" && exit 0
        exit 22 ;;
    esac
    # 動いている全録のコンテナの中から、印を置く（標準入力が印の中身）
    cat > "$F/exec-input"
    [ -f "$F/fail-exec" ] && exit 1 || true ;;
  image)
    # docker image inspect --format ... <参照>。ID（sha256:）で引くのは動いているコンテナのイメージ。
    # running-layersがなければ引けない（タグが付け替わったあと、と同じ）
    for a; do ref=$a; done
    # 残っていないイメージ（復元の記録のIDで引く。missing-imagesにあるIDは引けない）
    if [ -f "$F/missing-images" ] && grep -qxF "$ref" "$F/missing-images"; then exit 1; fi
    case "\${1-}" in
      # 控えのタグの一覧（{{.Repository}}:{{.Tag}} {{.ID}}）は prev-tags、ほかは image-ls
      ls)
        case "$*" in *Repository*) [ -f "$F/prev-tags" ] && cat "$F/prev-tags"; exit 0 ;; esac
        [ -f "$F/image-ls" ] && cat "$F/image-ls"; exit 0 ;;
      rm)
        echo "$2" >> "$F/image-rm.log"
        if [ -f "$F/image-rm-fail" ] && grep -qxF "$2" "$F/image-rm-fail"; then exit 1; fi
        exit 0 ;;
    esac
    case "$*" in
      *build-hash*) f="$F/label-$ref"; [ -f "$f" ] && cat "$f"; exit 0 ;;
    esac
    case "$*" in
      *"{{.Id}}"*mirune-mirakc*) [ -f "$F/mirakc-tag-id" ] && cat "$F/mirakc-tag-id" && exit 0; exit 1 ;;
      # webのタグのID（web-tag-id）。webを作り直したあと（web-up）は web-tag-id-after
      *"{{.Id}}"*mirune-web:dev)
        if [ -f "$F/web-up" ] && [ -f "$F/web-tag-id-after" ]; then cat "$F/web-tag-id-after"; exit 0; fi
        if [ -f "$F/web-tag-id" ]; then cat "$F/web-tag-id"; exit 0; fi ;;
    esac
    case "$ref" in
      mirune-worker:*) [ -f "$F/worker-built-image" ] && cat "$F/worker-built-image" || exit 1 ;;
      sha256:*) [ -f "$F/running-layers" ] && cat "$F/running-layers" || exit 1 ;;
      *) cat "$F/built-layers" ;;
    esac ;;
  compose)
    echo "COMPOSE_FILE=\${COMPOSE_FILE-} BUILDX_NO_DEFAULT_ATTESTATIONS=\${BUILDX_NO_DEFAULT_ATTESTATIONS-}" >> "$F/env.log"
    echo "MIRUNE_APP_VERSION=\${MIRUNE_APP_VERSION-}" >> "$F/app-version.log"
    if [ "\${1-}" = "--profile" ]; then shift 2; fi
    sub=$1; shift
    case "$sub" in
      config)
        # 全部のサービスの定義（引数なし）は、config-allがあればその内容
        if [ "$#" -eq 0 ] && [ -f "$F/config-all" ]; then cat "$F/config-all"; exit 0; fi
        case "\${1-}" in
          --services) cat "$F/services" ;;
          --hash)
            case "$*" in
              *worker*) [ -f "$F/worker-current-hash" ] && echo "worker $(cat "$F/worker-current-hash")" ;;
              *mirakc-b*) echo "mirakc-b $(cat "$F/b-current-hash")" ;;
              *) echo "mirakc-a $(cat "$F/current-hash")" ;;
            esac ;;
          *)
            case "$*" in
              web) printf 'services:\\n  web:\\n    image: mirune-web:dev\\n' ;;
              guard) printf 'services:\\n  guard:\\n    image: mirune-guard:dev\\n' ;;
              *worker*) printf 'services:\\n  worker:\\n    image: mirune-worker:cpu\\n' ;;
              *) printf 'services:\\n  mirakc-a:\\n    image: mirune-mirakc:dev\\n' ;;
            esac ;;
        esac ;;
      ps)
        case "$*" in
          *worker*) [ -f "$F/worker-cid" ] && cat "$F/worker-cid" || true ;;
          *) [ -f "$F/cid" ] && cat "$F/cid" || true ;;
        esac ;;
      build)
        echo "BUILDX_CONFIG=\${BUILDX_CONFIG-}" >> "$F/build-env.log"
        [ -f "$F/fail-build" ] && exit 1 || true ;;
      # 初期設定が済んでいるか（psqlの答え。setup-stateが t / f。なければ読めなかった）。
      # 適用済みのマイグレーションの数は、migrations-count（なければ読めなかった）
      exec)
        case "$*" in *__drizzle_migrations*) [ -f "$F/migrations-count" ] && cat "$F/migrations-count"; exit 0 ;; esac
        [ -f "$F/setup-state" ] && cat "$F/setup-state"; exit 0 ;;
      run)
        # 管理コマンド（変換の受け付けの合図）。drainはdrain-sleep秒かかり、drain-rcの終了コードで終わる
        case "$*" in
          *"admin admin convert drain"*)
            touch "$F/drain-active"
            rm -f "$F/drain-killed"
            # drain-sleep秒、1秒ずつ待つ。docker rm -f で名前のコンテナを停止されたら（drain-killed）、137で終わる
            if [ -f "$F/drain-sleep" ]; then
              i=0
              while [ "$i" -lt "$(cat "$F/drain-sleep")" ] && [ ! -f "$F/drain-killed" ]; do sleep 1; i=$((i + 1)); done
            fi
            [ -f "$F/drain-killed" ] && exit 137
            [ -f "$F/drain-out" ] && cat "$F/drain-out"
            exit "$(cat "$F/drain-rc" 2>/dev/null || echo 0)" ;;
          *"admin admin timeshift check"*)
            # 標準入力（全録の状態）を受け、check-outの内容を返す。なければ失敗する
            cat > "$F/check-input"
            [ -f "$F/check-out" ] && cat "$F/check-out" && exit 0
            exit 1 ;;
          *"admin admin backup now"*)
            [ -f "$F/backup-out" ] && cat "$F/backup-out"
            [ -f "$F/fail-backup" ] && exit 1
            exit 0 ;;
          *"admin admin update info"*)
            [ -f "$F/update-info" ] && cat "$F/update-info"
            exit 0 ;;
          *"admin admin mirakc reserve-busy"*)
            echo "busy=$(cat "$F/b-busy" 2>/dev/null || echo no)"
            exit 0 ;;
          *"admin admin mirakc generate"*)
            [ -f "$F/fail-generate" ] && exit 1
            # 古いイメージのmirakcへ、新しい受信の方法の設定は作らない（終了コード6）
            case "$*" in *"--target a"*) [ -f "$F/outdated-a" ] && exit 6 ;; *"--target b"*) [ -f "$F/outdated-b" ] && exit 6 ;; esac
            exit 0 ;;
          *"admin admin mirakc migrate --step status"*)
            # 全録の形（layout-statusの中身。なければ何も返さない）
            [ -f "$F/layout-status" ] && cat "$F/layout-status"
            exit 0 ;;
          *"admin admin mirakc migrate --step prepare"*)
            [ -f "$F/fail-prepare" ] && exit 1
            exit 0 ;;
          *"admin admin mirakc migrate --step commit"*)
            [ -f "$F/fail-commit" ] && exit 1
            exit 0 ;;
          *"admin admin convert resume"*)
            [ -f "$F/fail-resume" ] && exit 1
            rm -f "$F/drain-active"
            exit 0 ;;
        esac
        [ -f "$F/fail-run" ] && exit 1 || true ;;
      up)
        case " $* " in *" web "*) [ -f "$F/fail-up" ] && exit 1; touch "$F/web-up" ;; esac
        case " $* " in
          *" mirakc-a "*)
            # 作り直す時点で、印がもう置かれているか（置いた順を確かめる）
            ls "\${MARKDIR-/nonexistent}" > "$F/marks-at-up" 2>/dev/null || true
            new_cid
            echo "sha256:new-$$" > "$F/running-image"
            cp "$F/built-layers" "$F/running-layers"
            cp "$F/current-hash" "$F/running-hash" ;;
        esac
        [ -f "$F/accident" ] && new_cid || true ;;
    esac ;;
esac
exit 0
`;

// 片づけの前後の空きを返す差し替えのdf。df-seqの先頭の行を1行ずつ使う（空きのKB）
const FAKE_DF = `#!/bin/sh
echo "Filesystem 1024-blocks Used Available Capacity Mounted"
if [ -s "$FAKE/df-seq" ]; then
  v=$(head -n 1 "$FAKE/df-seq")
  tail -n +2 "$FAKE/df-seq" > "$FAKE/df-seq.tmp"; mv "$FAKE/df-seq.tmp" "$FAKE/df-seq"
  echo "/dev/x 1000000000 1 $v 1% /"
fi
`;

const FAKE_CURL = `#!/bin/sh
[ -f "$FAKE/timeshift.json" ] && cat "$FAKE/timeshift.json" || exit 22
`;

let root: string;
let fake: string;
let deploy: string;
let state: string;

const put = (name: string, text: string) => {
  writeFileSync(join(fake, name), text);
};
const calls = () => readFileSync(join(fake, 'calls.log'), 'utf8').split('\n');
const called = (re: RegExp) => calls().some((l) => re.test(l));

const timeshift = (flags: boolean[]) =>
  JSON.stringify(flags.map((recording, i) => ({ name: `r${i}`, numRecords: 2, recording })));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mirune-update-'));
  fake = join(root, 'fake');
  deploy = join(root, 'deploy');
  state = join(root, 'state');
  const bin = join(root, 'bin');
  mkdirSync(fake, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(deploy, 'mirakc'), { recursive: true });
  writeFileSync(join(deploy, 'compose.yml'), 'name: mirune\n');
  writeFileSync(join(deploy, 'mirakc', 'Dockerfile'), 'FROM mirakc\n');
  writeFileSync(join(deploy, 'mirakc', 'entrypoint.sh'), 'echo entry\n');
  writeFileSync(join(bin, 'docker'), FAKE_DOCKER);
  writeFileSync(join(bin, 'curl'), FAKE_CURL);
  writeFileSync(join(bin, 'df'), FAKE_DF);
  chmodSync(join(bin, 'df'), 0o755);
  chmodSync(join(bin, 'docker'), 0o755);
  chmodSync(join(bin, 'curl'), 0o755);

  // 変更なしの状態：全録は動いていて、イメージも定義も同じ。記録も済み
  put('calls.log', '');
  put('live-restore', 'true\n');
  put('cid', 'cid-original\n');
  put('running-image', 'sha256:img1\n');
  put('running-layers', 'layersA\n');
  put('built-layers', 'layersA\n');
  put('running-hash', 'hash1\n');
  put('current-hash', 'hash1\n');
  put('b-current-hash', 'hash1\n');
  put('services', 'postgres\nredis\ndb-migrate\nweb\nworker\nmirakc-b\n');
  put('timeshift.json', timeshift([true, true]));
  record();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function record() {
  const r = spawnSync('sh', [updateSh, '--baseline'], { encoding: 'utf8', env: envFor() });
  expect(r.status).toBe(0);
}

function envFor(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: `${join(root, 'bin')}:${process.env.PATH ?? ''}`,
    FAKE: fake,
    DEPLOY_DIR: deploy,
    UPDATE_STATE_DIR: state,
    UPDATE_RECOVER_WAIT: '0',
    ...extra,
  };
}

function run(args: string[] = [], input = '', extra: Record<string, string> = {}) {
  const r = spawnSync('sh', [updateSh, ...args], { encoding: 'utf8', input, env: envFor(extra) });
  return { status: r.status, out: r.stdout + r.stderr };
}

const recreatedA = () => called(/^docker compose .*\bup\b.* mirakc-a\b/);

describe('変更がないとき', () => {
  it('本体のみをbuild・再作成し、全録のコンテナには触れず、録画中を表示する', () => {
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).toContain('全録（mirakc-a）に変更はありません');
    expect(r.out).toContain('コンテナIDは変更されていません');
    expect(r.out).toContain('全録：2局すべてが録画中です');
    expect(recreatedA()).toBe(false);
    expect(readFileSync(join(fake, 'cid'), 'utf8')).toBe('cid-original\n');
  });

  it('イメージは1つずつ作る（同時に作ると、始まりの負荷が重なって全録が欠ける）', () => {
    const r = run();
    expect(r.status).toBe(0);
    const builds = calls().filter((l) => /^docker compose build\b/.test(l));
    expect(builds.length).toBeGreaterThan(1);
    for (const l of builds) expect(l).toMatch(/^docker compose build \S+$/);
  });

  it('db-migrateを本体の再作成より先に流す。postgresとredisが先', () => {
    run();
    const log = calls();
    const idx = (re: RegExp) => log.findIndex((l) => re.test(l));
    const stores = idx(/ up .*--no-deps postgres redis/);
    const migrate = idx(/ run --rm --no-deps db-migrate/);
    const body = idx(/ up .*--no-deps .*web/);
    expect(stores).toBeGreaterThan(-1);
    expect(migrate).toBeGreaterThan(stores);
    expect(body).toBeGreaterThan(migrate);
    // 全録・db-migrate・管理CLIはupの対象にしない。mirakc-bは--waitの対象にせず、別に起こす
    const upBody = log[body] ?? '';
    expect(upBody).not.toMatch(/mirakc-a|db-migrate|admin|mirakc-b/);
    expect(upBody).toContain('--wait');
    expect(idx(/ up .*--no-deps mirakc-b$/)).toBeGreaterThan(body);
  });

  it('初期設定の前（mirakc-bがunhealthy）でも、更新はmirakc-bの起動を待って止まらない。健康だったときのみ待つ', () => {
    const r = run();
    expect(r.status).toBe(0);
    const bUp = calls().find((l) => / up .*--no-deps mirakc-b$/.test(l)) ?? '';
    expect(bUp).not.toContain('--wait');
    expect(r.out).toContain('起動の完了は待機しません');
    // 動いていて健康だったとき（初期設定のあと）は、戻るのを待つ
    put('b-healthy', '');
    put('calls.log', '');
    run();
    const bUpWait = calls().find((l) => / up .*--no-deps mirakc-b$/.test(l)) ?? '';
    expect(bUpWait).toContain('--wait');
  });

  describe('予約・視聴の仕組み（mirakc-b）の置き換え', () => {
    const bUp = () => called(/ up .*--no-deps mirakc-b$/);
    const buildHash = () =>
      spawnSync(
        'sh',
        [
          '-c',
          `. "${join(updateSh, '..', 'lib.sh')}"; mirakc_build_hash "${join(deploy, 'mirakc')}"`,
        ],
        {
          encoding: 'utf8',
        },
      ).stdout.trim();

    it('イメージの指紋と定義が同じなら置き換えない（buildのビルドキャッシュが消えて別のイメージIDになっても）', () => {
      put('b-build-hash', `${buildHash()}\n`);
      const r = run();
      expect(r.status).toBe(0);
      expect(bUp()).toBe(false);
      expect(r.out).toContain('置き換えません');
    });

    it('指紋が違い（ラベルなしを含む）、予約録画中なら、置き換えを次に回して知らせる。設定の再作成は流す', () => {
      put('b-busy', 'yes\n');
      const r = run();
      expect(r.status).toBe(0);
      expect(bUp()).toBe(false);
      expect(r.out).toContain(
        '予約録画中のため、予約録画のソフトは置き換えませんでした。録画が完了してから、もう一度更新のコマンドを実行してください。',
      );
      expect(called(/mirakc generate --target b --reload-if-changed/)).toBe(true);
    });

    it('指紋が違い、予約録画中でなければ置き換える。録画中かを確認できないときは延ばす', () => {
      run();
      expect(bUp()).toBe(true);
      put('calls.log', '');
      put('b-busy', '\n');
      run();
      expect(bUp()).toBe(false);
    });

    it('指紋が同じでも、定義が変わっていれば置き換える', () => {
      put('b-build-hash', `${buildHash()}\n`);
      put('b-current-hash', 'hash2\n');
      run();
      expect(bUp()).toBe(true);
    });
  });

  it('マイグレーションの前に、データベースのバックアップを1回取る。取れなければ、何も作り直さずに中止する', () => {
    run();
    const log = calls();
    const idx = (re: RegExp) => log.findIndex((l) => re.test(l));
    const stores = idx(/ up .*--no-deps postgres redis/);
    const backup = idx(/ run --rm --no-deps -T admin admin backup now$/);
    const migrate = idx(/ run --rm --no-deps db-migrate/);
    expect(backup).toBeGreaterThan(stores);
    expect(migrate).toBeGreaterThan(backup);
    expect(log.filter((l) => l.includes('backup now'))).toHaveLength(1);

    put('fail-backup', '');
    put('calls.log', '');
    const r = run();
    expect(r.status).toBe(1);
    expect(r.out).toContain(
      'マイグレーションの前のバックアップの作成に失敗したため、更新を中止しました',
    );
    expect(called(/ run --rm --no-deps db-migrate/)).toBe(false);
    expect(called(/ up .*--no-deps .*web/)).toBe(false);
  });

  it('--no-db-backupなら、バックアップを取らない', () => {
    put('fail-backup', '');
    const r = run(['--no-db-backup']);
    expect(r.status).toBe(0);
    expect(called(/backup now/)).toBe(false);
  });

  it('すべてのupに --no-depsを付ける', () => {
    run();
    for (const l of calls().filter((l) => l.includes(' up '))) expect(l).toContain('--no-deps');
  });

  it('mirakc-bが有効でなければ（servicesに出ない）名指しで起こさない', () => {
    put('services', 'postgres\nredis\ndb-migrate\nweb\nworker\n');
    run();
    expect(called(/mirakc-b/)).toBe(false);
    expect(called(/mirakc generate --target b/)).toBe(false);
  });

  it('本体を再作成したあとで、予約・視聴用の設定を再作成、変更されたときのみ反映する。全録の設定は今すぐ反映せず、メンテナンス時刻に回す', () => {
    const r = run();
    expect(r.status).toBe(0);
    const log = calls();
    const body = log.findIndex((l) => / up .*--no-deps .*web/.test(l));
    const generate = log.findIndex((l) => l.includes('admin admin mirakc generate'));
    expect(generate).toBeGreaterThan(body);
    expect(log[generate]).toContain(
      'run --rm --no-deps -T admin admin mirakc generate --target b --reload-if-changed',
    );
    expect(called(/mirakc generate --target a --reload/)).toBe(false);
    const a = log.findIndex((l) => l.includes('mirakc generate --target a'));
    expect(a).toBeGreaterThan(generate);
    expect(log[a]).toContain(
      'run --rm --no-deps -T admin admin mirakc generate --target a --at-maintenance',
    );
  });

  it('動作している全録のイメージが新しい受信の方法に対応していなければ、全録の設定は作らず、全録を再作成するよう警告する（予約・視聴は別に見る）', () => {
    put('outdated-a', '');
    const r = run();
    expect(r.status).toBe(2);
    expect(r.out).toContain('警告：全録は、新しい受信の方法に切り替えていません');
    expect(r.out).toContain('--include-recording');
    expect(r.out).not.toContain('全録の設定を確認できませんでした');
    expect(r.out).not.toContain('警告：予約・視聴用');
  });

  it('予約・視聴の仕組みが古いイメージのままなら、同じ守りで警告する', () => {
    put('outdated-b', '');
    const r = run();
    expect(r.status).toBe(2);
    expect(r.out).toContain('警告：予約・視聴用の設定は、古いイメージの予約録画のソフト');
  });

  it('予約・視聴用の設定を作り直せなくても、更新は停止せずに案内する', () => {
    put('fail-generate', '');
    const r = run();
    expect(r.status).toBe(2);
    expect(r.out).toContain('予約・視聴用の設定を再作成することができませんでした');
    expect(r.out).toContain('更新は完了しましたが');
  });

  it('初期設定の前は、予約・視聴用の設定と全録の状態の警告を「情報」にして、終了コードに数えない', () => {
    put('setup-state', 'f\n');
    put('fail-generate', '');
    rmSync(join(fake, 'timeshift.json'));
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).toContain(
      '情報    予約・視聴用の設定の再作成は、初期設定の前のためスキップしました',
    );
    expect(r.out).toContain('情報    全録の状態の確認は、初期設定の前のためスキップしました');
    expect(r.out).toContain('情報    全録の設定の確認は、初期設定の前のためスキップしました');
    expect(r.out).not.toContain('警告：');
    expect(called(/mirakc generate/)).toBe(false);
  });

  it('初期設定のあと（済み）は、同じ失敗を警告にする', () => {
    put('setup-state', 't\n');
    put('fail-generate', '');
    rmSync(join(fake, 'timeshift.json'));
    const r = run();
    expect(r.status).toBe(2);
    expect(r.out).toContain('警告：予約・視聴用の設定を再作成することができませんでした');
    expect(r.out).toContain('警告：全録の設定を確認できませんでした');
    expect(r.out).toContain('警告：全録の状態の読み取りに失敗しました');
  });

  it('--compose-fileをCOMPOSE_FILEとしてdocker composeに渡す', () => {
    run(['--compose-file', 'compose.yml:compose.local.yml']);
    expect(readFileSync(join(fake, 'env.log'), 'utf8')).toContain(
      'COMPOSE_FILE=compose.yml:compose.local.yml',
    );
  });
});

describe('全録に変更があるとき', () => {
  beforeEach(() => {
    put('built-layers', 'layersB\n');
  });

  it('指定も確認もなければ作り直さない。停止することと長さを表示し、本体の更新は進める', () => {
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).toContain('イメージが新しくなっています');
    expect(r.out).toContain('数十秒から約85秒');
    expect(r.out).toContain('yesと入力');
    expect(recreatedA()).toBe(false);
    expect(called(/ run --rm --no-deps db-migrate/)).toBe(true);
    expect(called(/ up .*--no-deps .*web/)).toBe(true);
    expect(readFileSync(join(fake, 'cid'), 'utf8')).toBe('cid-original\n');
  });

  it('yesと入力すると再作成、基準を記録し修正する', () => {
    const r = run([], 'yes\n');
    expect(r.status).toBe(0);
    expect(recreatedA()).toBe(true);
    expect(r.out).toContain('mirakc-aを再作成しました');
    expect(readFileSync(join(fake, 'cid'), 'utf8')).not.toBe('cid-original\n');
    // 作り直したあとは、同じ状態で再実行しても変更なし
    const again = run();
    expect(again.out).toContain('変更はありません');
  });

  it('全録を再作成するときは、再作成したあとに全録の設定を確認する（新しいイメージが受信の方法を持つ）', () => {
    const r = run([], 'yes\n');
    expect(r.status).toBe(0);
    const log = calls();
    const recreate = log.findIndex((l) => /^docker compose .*\bup\b.* mirakc-a\b/.test(l));
    const a = log.findIndex((l) => l.includes('mirakc generate --target a'));
    expect(recreate).toBeGreaterThan(-1);
    expect(a).toBeGreaterThan(recreate);
  });

  it('yes以外（no、空、y）では作り直さない', () => {
    for (const input of ['no\n', '\n', 'y\n', '']) {
      expect(run([], input).status).toBe(0);
    }
    expect(recreatedA()).toBe(false);
  });

  it('--include-recordingなら確認なしで再作成する', () => {
    const r = run(['--include-recording']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('--include-recordingが指定されているため');
    expect(recreatedA()).toBe(true);
  });

  it('--checkはbuildと判定のみで、何も作り直さない', () => {
    const r = run(['--check', '--include-recording']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('イメージが新しくなっています');
    expect(called(/ build/)).toBe(true);
    expect(called(/ (up|run) /)).toBe(false);
  });
});

describe('変更の種類ごと', () => {
  it('composeの定義のハッシュが違えば変更とみなす', () => {
    put('current-hash', 'hash2\n');
    const r = run();
    expect(r.out).toContain('composeのmirakc-aの定義が変更されています');
    expect(recreatedA()).toBe(false);
  });

  it('deploy/mirakc/ の内容が変われば変更とみなす', () => {
    writeFileSync(join(deploy, 'mirakc', 'entrypoint.sh'), 'echo changed\n');
    const r = run();
    expect(r.out).toContain('deploy/mirakc/ の内容が変更されています');
    expect(recreatedA()).toBe(false);
  });

  it('deploy/mirakc/ の記録がなければ注意を出すが、変更とはみなさない', () => {
    rmSync(state, { recursive: true, force: true });
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).toContain('前回の記録がない');
    expect(r.out).toContain('変更はありません');
  });

  it('全録のコンテナが未作成なら、指定がなければ作らない', () => {
    rmSync(join(fake, 'cid'));
    const r = run();
    expect(r.out).toContain('作成されていないため');
    expect(recreatedA()).toBe(false);
    expect(run(['--include-recording']).out).toContain('作成します');
    expect(recreatedA()).toBe(true);
  });
});

describe('再作成の検出と確認', () => {
  it('意図せず全録のコンテナIDが変更されたら警告し、終了コード2にする', () => {
    put('accident', '');
    const r = run();
    expect(r.status).toBe(2);
    expect(r.out).toContain('警告：mirakc-aが意図せず再作成されました');
  });

  it('録画中の局が足りなければ警告する', () => {
    put('timeshift.json', timeshift([true, false]));
    const r = run();
    expect(r.status).toBe(2);
    expect(r.out).toContain('2局のうち1局のみが録画中');
  });

  it('録画中でない局がすべて放送休止なら、警告にしない', () => {
    put('timeshift.json', timeshift([true, false]));
    put('check-out', '1 2 1\n\nＢＳ１１イレブン\n');
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).toContain('ＢＳ１１イレブンは放送休止のため停止しています');
    expect(r.out).not.toContain('警告');
    // 全録の状態を管理コマンドの標準入力に渡している
    expect(readFileSync(join(fake, 'check-input'), 'utf8')).toBe(timeshift([true, false]));
  });

  it('放送休止のほかにも停止している局があれば、休止を除いて警告する', () => {
    put('timeshift.json', timeshift([true, false, false]));
    put('check-out', '1 3 1\n日テレ１\nＢＳ１１イレブン\n');
    const r = run();
    expect(r.status).toBe(2);
    expect(r.out).toContain('3局のうち1局のみが録画中です（放送休止の1局を除く）');
    expect(r.out).toContain('日テレ１の録画が継続しているか確認してください');
  });

  it('休止かどうかを確認できなければ警告する', () => {
    put('timeshift.json', timeshift([true, false]));
    const r = run();
    expect(r.status).toBe(2);
    expect(r.out).toContain('2局のうち1局のみが録画中');
  });

  it('全録の状態を読めなければ警告する', () => {
    rmSync(join(fake, 'timeshift.json'));
    const r = run();
    expect(r.status).toBe(2);
    expect(r.out).toContain('全録の状態の読み取りに失敗しました');
  });
});

describe('live-restoreと守りの警告', () => {
  it('live-restoreが無効なら警告する', () => {
    put('live-restore', 'false\n');
    const r = run();
    expect(r.status).toBe(2);
    expect(r.out).toContain('live-restoreが有効ではありません');
  });

  it('COMPOSE_PROFILESにrecordingがあれば警告する', () => {
    const r = run([], '', { COMPOSE_PROFILES: 'managed-b,recording' });
    expect(r.status).toBe(2);
    expect(r.out).toContain('recordingが含まれています');
  });
});

describe('廃止したLAN越しのカードリーダーの案内', () => {
  it('待機のサービスがあれば、--regenerate-composeでの削除を案内する（更新では削除しない。停止しない）', () => {
    const fsroot = join(root, 'fsroot');
    const unit = join(fsroot, 'etc', 'systemd', 'system', 'mirune-card-usbip.service');
    expect(run([], '', { UPDATE_FS_ROOT: fsroot }).out).not.toContain('LAN越し');
    mkdirSync(dirname(unit), { recursive: true });
    writeFileSync(unit, '[Unit]\n');
    const r = run([], '', { UPDATE_FS_ROOT: fsroot });
    expect(r.status).toBe(0);
    expect(r.out).toContain(
      'LAN越しのカードリーダーは廃止しました。./install/install.sh --regenerate-compose で、待機のサービス（mirune-card-usbip.service）を削除してください。',
    );
    expect(existsSync(unit)).toBe(true);
  });

  it('接続の設定（card-remote.conf）があれば、カードリーダーを移すよう警告する', () => {
    const data = join(root, 'data');
    mkdirSync(join(data, 'mirakc-a'), { recursive: true });
    writeFileSync(join(deploy, '.env'), `MIRUNE_DATA_DIR=${data}\n`);
    expect(run().out).not.toContain('LAN越し');
    writeFileSync(join(data, 'mirakc-a', 'card-remote.conf'), 'address=192.0.2.10\n');
    const r = run();
    expect(r.status).toBe(2);
    expect(r.out).toContain('カードリーダーをチューナーPCかこのマシンに接続してください');
  });

  it('USBのデバイスを渡していない compose.local.yml でも、もう案内しない', () => {
    writeFileSync(join(deploy, 'compose.local.yml'), 'services: {}\n');
    expect(run().out).not.toContain('USBのデバイスがまだ渡されていません');
  });
});

describe('失敗したとき', () => {
  it('途中で停止し、どこまで進んだかを表示する。以降の手順には進まない', () => {
    put('fail-run', '');
    const r = run();
    expect(r.status).toBe(1);
    expect(r.out).toContain('更新を途中で中止しました');
    expect(r.out).toContain('・build');
    expect(r.out).toContain('中止した手順：db-migrate');
    expect(r.out).toContain('この更新では再作成していません');
    expect(called(/ up .*--no-deps .*web/)).toBe(false);
    expect(recreatedA()).toBe(false);
  });

  it('compose.ymlがなければ停止する', () => {
    rmSync(join(deploy, 'compose.yml'));
    const r = run();
    expect(r.status).toBe(1);
    expect(r.out).toContain('compose.ymlが見つかりません');
  });
});

describe('イメージの判定（イメージIDではなく中身の指紋）', () => {
  it('層が同じでIDのみ違うなら、変更なし', () => {
    // buildのたびにタグのIDが変わっても（attestationなど）、層と設定が同じなら同じ
    put('running-image', 'sha256:0e39\n');
    const r = run();
    expect(r.out).toContain('変更はありません');
    expect(recreatedA()).toBe(false);
  });

  it('動作しているコンテナのイメージを引けなくても、記録があれば判定できる', () => {
    rmSync(join(fake, 'running-layers'));
    expect(run().out).toContain('変更はありません');
    put('built-layers', 'layersB\n');
    const r = run();
    expect(r.out).toContain('イメージが新しくなっています');
    expect(recreatedA()).toBe(false);
  });

  it('記録がなく、動作しているコンテナのイメージも引けなければ、判定できないと注意する（変更とはみなさない）', () => {
    rmSync(join(state, 'mirakc-a.image-fp'));
    rmSync(join(fake, 'running-layers'));
    put('built-layers', 'layersB\n');
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).toContain('イメージの中身の基準がない');
    expect(r.out).toContain('--baseline');
    expect(r.out).toContain('変更はありません');
    expect(recreatedA()).toBe(false);
  });

  it('記録がなくても、動作しているコンテナのイメージを引ければ、それと比べる', () => {
    rmSync(join(state, 'mirakc-a.image-fp'));
    expect(run().out).toContain('変更はありません');
    put('built-layers', 'layersB\n');
    expect(run().out).toContain('イメージが新しくなっています');
  });

  it('再作成したあとは、その時点の指紋が基準になる（動作しているコンテナのイメージを引けなくても）', () => {
    put('built-layers', 'layersB\n');
    expect(run([], 'yes\n').out).toContain('mirakc-aを再作成しました');
    rmSync(join(fake, 'running-layers'));
    const again = run();
    expect(again.out).toContain('変更はありません');
    expect(again.out).not.toContain('基準がない');
  });

  it('作り直さないと答えたときは、基準を更新しない（次も変更として出る）', () => {
    put('built-layers', 'layersB\n');
    run([], 'no\n');
    expect(run([], 'no\n').out).toContain('イメージが新しくなっています');
  });

  it('buildにattestationを付けない環境変数を渡す', () => {
    run();
    expect(readFileSync(join(fake, 'env.log'), 'utf8')).toContain(
      'BUILDX_NO_DEFAULT_ATTESTATIONS=1',
    );
  });
});

describe('基準の記録', () => {
  it('--baselineは、動作しているコンテナのイメージの指紋と deploy/mirakc/ の内容を記録する', () => {
    rmSync(state, { recursive: true, force: true });
    const r = run(['--baseline']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('動作しているmirakc-aのイメージの中身を、基準として記録しました');
    expect(existsSync(join(state, 'mirakc-a.files-hash'))).toBe(true);
    expect(existsSync(join(state, 'mirakc-a.image-fp'))).toBe(true);
    expect(called(/ (build|up|run) /)).toBe(false);
  });

  it('動作しているコンテナのイメージを引けなければ、現在のタグの中身で記録し、注意を出す', () => {
    rmSync(state, { recursive: true, force: true });
    rmSync(join(fake, 'running-layers'));
    const r = run(['--baseline']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('同じとみなして記録しました');
    expect(existsSync(join(state, 'mirakc-a.image-fp'))).toBe(true);
    expect(run().out).toContain('変更はありません');
  });

  it('全録のコンテナがなければ失敗する', () => {
    rmSync(join(fake, 'cid'));
    expect(run(['--baseline']).status).toBe(1);
  });

  it('知らないオプションは失敗する', () => {
    expect(run(['--nope']).status).toBe(1);
  });
});

describe('workerを置き換える前に、変換の終わりを待つ（CMの解析は待たない）', () => {
  /** 動いているworkerがいる状態。changedなら、ビルドしたイメージが動いているものと違う */
  function workerRunning(options: { changed?: boolean; hashChanged?: boolean } = {}) {
    put('worker-cid', 'worker-cid-1\n');
    put('worker-running-image', 'sha256:w1\n');
    put('worker-built-image', options.changed === true ? 'sha256:w2\n' : 'sha256:w1\n');
    put('worker-running-hash', 'wh1\n');
    put('worker-current-hash', options.hashChanged === true ? 'wh2\n' : 'wh1\n');
  }
  const drainCall = () => calls().find((l) => / run .*admin admin convert drain/.test(l));
  const resumeCall = () => calls().find((l) => / run .*admin admin convert resume/.test(l));
  const idx = (re: RegExp) => calls().findIndex((l) => re.test(l));

  it('イメージが変更されるなら、db-migrateのあと・本体の再作成の前にdrain --wait（既定60分）し、再作成したあとでresumeする', () => {
    workerRunning({ changed: true });
    const r = run();
    expect(r.status).toBe(0);
    expect(drainCall()).toContain('convert drain --wait --timeout 60');
    const migrate = idx(/ run --rm --no-deps db-migrate/);
    const drain = idx(/admin admin convert drain/);
    const body = idx(/ up .*--no-deps .*web/);
    const resume = idx(/admin admin convert resume/);
    expect(drain).toBeGreaterThan(migrate);
    expect(body).toBeGreaterThan(drain);
    expect(resume).toBeGreaterThan(body);
    expect(r.out).toContain(
      '== 変換の完了の待機（workerを置き換える前に。上限60分、残りの目安が長ければ延長する）',
    );
    expect(r.out).not.toContain('変換とCMの解析の完了を待機');
    // CMの解析は待たずに中断し、入れ替えのあとでやり直すことを伝える
    expect(r.out).toContain(
      'CMの解析は待機せずに中断し、workerを置き換えたあとで最初からやり直します。',
    );
    // 合図は変換とCMの解析の両方の受け付けを止めるので、再開の表示は両方を言う
    expect(r.out).toContain('変換とCMの解析の受け付けの再開');
    // 管理コマンドは常駐しないadminで、依存を起こさず、端末を使わずに呼ぶ。待機をやめるときのために名前を付ける
    expect(drainCall()).toContain(
      'run --name mirune-convert-wait --rm --no-deps -T admin admin convert drain',
    );
  });

  it('使い方の説明も、待つのは変換のみで、CMの解析は待たずに中断すると書く', () => {
    const r = run(['--help']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('変換中の番組の完了を待機する上限（既定60分）');
    expect(r.out).toContain('CMの解析は待機せずに中断し、更新のあとで最初からやり直します');
    expect(r.out).not.toContain('CMの解析の完了を待機');
  });

  it('定義（config-hash）が変更されるときも待つ', () => {
    workerRunning({ hashChanged: true });
    run();
    expect(drainCall()).toBeDefined();
    expect(resumeCall()).toBeDefined();
  });

  it('workerのイメージも定義も変更されない（webのみが変更される）なら、待たず、停止せず、workerに触れることを言わない', () => {
    workerRunning();
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).toContain('workerのイメージと定義は変更されていません');
    expect(drainCall()).toBeUndefined();
    expect(resumeCall()).toBeUndefined();
  });

  it('workerのコンテナがまだなければ、待たない', () => {
    const r = run();
    expect(r.out).toContain('workerのコンテナは、まだ作成されていません');
    expect(drainCall()).toBeUndefined();
  });

  it('servicesにworkerがなければ、待たない', () => {
    put('services', 'postgres\nredis\ndb-migrate\nweb\n');
    workerRunning({ changed: true });
    run();
    expect(drainCall()).toBeUndefined();
  });

  it('変更されるかどうかを確認できなければ、変更されるものとして待つ', () => {
    workerRunning();
    rmSync(join(fake, 'worker-built-image'));
    const r = run();
    expect(r.out).toContain('変更されるものとして扱います');
    expect(drainCall()).toBeDefined();
    expect(resumeCall()).toBeDefined();
  });

  it('--no-wait-convertなら、待たず、合図も置かずに置き換える', () => {
    workerRunning({ changed: true });
    const r = run(['--no-wait-convert']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('変換の完了を待機せずにworkerを置き換えます');
    expect(r.out).toContain('変換中の番組とCMの解析は最初からやり直しになります');
    expect(drainCall()).toBeUndefined();
    expect(resumeCall()).toBeUndefined();
    expect(called(/ up .*--no-deps .*web/)).toBe(true);
  });

  it('--convert-timeoutとUPDATE_CONVERT_TIMEOUTで待つ上限（分）を変えられる。整数でなければ失敗する', () => {
    workerRunning({ changed: true });
    run(['--convert-timeout', '15']);
    expect(drainCall()).toContain('--timeout 15');
    put('calls.log', '');
    run([], '', { UPDATE_CONVERT_TIMEOUT: '90' });
    expect(drainCall()).toContain('--timeout 90');
    for (const bad of ['0', 'abc', '-1', '1.5']) {
      const r = run(['--convert-timeout', bad]);
      expect(r.status).toBe(1);
      expect(r.out).toContain('1以上の整数');
    }
    expect(run(['--convert-timeout']).status).toBe(1);
  });

  it('時間切れ（終了コード3）なら、workerを置き換えずに中止し、合図を外す', () => {
    workerRunning({ changed: true });
    put('drain-rc', '3\n');
    const r = run();
    expect(r.status).toBe(1);
    expect(r.out).toContain(
      '60分待機しても変換が完了しなかったため、workerは置き換えずに中止しました',
    );
    expect(r.out).not.toContain('CMの解析が完了しなかった');
    expect(r.out).toContain('workerは置き換えずに中止しました');
    expect(r.out).toContain('--no-wait-convert');
    expect(called(/ up .*--no-deps .*web/)).toBe(false);
    expect(resumeCall()).toBeDefined();
    expect(existsSync(join(fake, 'drain-active'))).toBe(false);
  });

  it('待てなかった（その他の終了コード）ときも、置き換えずに中止し、合図を外す', () => {
    workerRunning({ changed: true });
    put('drain-rc', '1\n');
    const r = run();
    expect(r.status).toBe(1);
    expect(r.out).toContain('変換の完了を待機できませんでした（終了コード1）');
    expect(called(/ up .*--no-deps .*web/)).toBe(false);
    expect(resumeCall()).toBeDefined();
  });

  it('変換中のマシンが合図を知らない古いバージョン（終了コード5）なら、待たずに置き換えて、再開する。警告にはしない', () => {
    workerRunning({ changed: true });
    put('drain-rc', '5\n');
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).toContain('更新の合図に対応していないバージョン');
    expect(called(/ up .*--no-deps .*web/)).toBe(true);
    expect(resumeCall()).toBeDefined();
  });

  it('置き換えが失敗しても、合図を外す', () => {
    workerRunning({ changed: true });
    put('fail-up', '');
    const r = run();
    expect(r.status).toBe(1);
    expect(r.out).toContain('更新を途中で中止しました');
    expect(r.out).toContain('変換とCMの解析の受け付けを再開します');
    expect(resumeCall()).toBeDefined();
    expect(existsSync(join(fake, 'drain-active'))).toBe(false);
  });

  it('再開できなかったときは警告し、自動で外れることを伝える（終了コード2）', () => {
    workerRunning({ changed: true });
    put('fail-resume', '');
    const r = run();
    expect(r.status).toBe(2);
    expect(r.out).toContain('変換とCMの解析の受け付けを再開できませんでした');
    expect(r.out).toContain('自動で再開されます');
  });

  it('待っている間にCtrl-C（SIGINT）で中断されても、合図を外す', async () => {
    workerRunning({ changed: true });
    put('drain-sleep', '2\n');
    const child = spawn('sh', [updateSh], { env: envFor() });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (out += chunk.toString()));
    // drainを呼んだところで中断する
    const deadline = Date.now() + 15_000;
    while (!existsSync(join(fake, 'drain-active'))) {
      if (Date.now() > deadline) throw new Error('drainが呼ばれなかった');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    child.kill('SIGINT');
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
    expect(code).toBe(130);
    expect(out).toContain('変換とCMの解析の受け付けを再開します');
    expect(resumeCall()).toBeDefined();
    expect(existsSync(join(fake, 'drain-active'))).toBe(false);
    expect(called(/ up .*--no-deps .*web/)).toBe(false);
  });

  it('画面の「待機せずに続行する」の印で待機をやめ、合図を置いたままworkerを置き換えて、最後に再開する', async () => {
    workerRunning({ changed: true });
    put('drain-sleep', '20\n');
    const child = spawn('sh', [updateSh], { env: envFor({ UPDATE_WAIT_INFO_EVERY: '1' }) });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (out += chunk.toString()));
    const deadline = Date.now() + 15_000;
    while (!existsSync(join(fake, 'drain-active'))) {
      if (Date.now() > deadline) throw new Error('drainが呼ばれなかった');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    writeFileSync(join(state, 'skip-convert-wait'), '');
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
    expect(code, out).toBe(0);
    expect(out).toContain('「待機せずに続行する」が選択されたため');
    expect(out).toContain('置き換えたあとのworkerが最初から変換します');
    expect(called(/^docker rm -f mirune-convert-wait/)).toBe(true);
    const body = idx(/ up .*--no-deps .*web/);
    expect(body).toBeGreaterThan(idx(/admin admin convert drain/));
    expect(idx(/admin admin convert resume/)).toBeGreaterThan(body);
    // 印は消す（次の更新で取り違えない）
    expect(existsSync(join(state, 'skip-convert-wait'))).toBe(false);
  }, 30_000);

  it('前の更新の印が残っていても、待機の始めに消すので待機をやめない', () => {
    workerRunning({ changed: true });
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'skip-convert-wait'), '');
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).not.toContain('「待機せずに続行する」が選択されたため');
  });

  it('待っている間の管理コマンドの表示（変換の進み具合と、待たないCMの解析）を、そのまま利用者に見せる', () => {
    workerRunning({ changed: true });
    put(
      'drain-out',
      'CMの解析中：1本（終わりを待たない。workerを置き換えると停止し、新しいworkerが最初からやり直す）\n  CMの位置  アニメ（日テレ１）  ロゴの検出  残り約5分（目安）\n変換中の番組はなくなった\n',
    );
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).toContain('CMの位置  アニメ（日テレ１）  ロゴの検出  残り約5分（目安）');
    const drain = calls().findIndex((l) => l.includes('admin admin convert drain'));
    const body = calls().findIndex((l) => / up .*--no-deps .*web/.test(l));
    expect(body).toBeGreaterThan(drain);
  });

  it('今の運用の呼び出し（標準入力のno）がそのまま動き、変換を待つ。全録の確認は変更されない', () => {
    workerRunning({ changed: true });
    put('built-layers', 'layersB\n');
    const r = run(['--compose-file', 'compose.yml:compose.local.yml:compose.nvidia.yml'], 'no\n');
    expect(r.status).toBe(0);
    expect(drainCall()).toBeDefined();
    expect(resumeCall()).toBeDefined();
    expect(r.out).toContain('全録を再作成しますか？');
    expect(recreatedA()).toBe(false);
    expect(readFileSync(join(fake, 'cid'), 'utf8')).toBe('cid-original\n');
    // 管理コマンドの呼び出しにもCOMPOSE_FILEが渡る
    expect(readFileSync(join(fake, 'env.log'), 'utf8')).toContain(
      'COMPOSE_FILE=compose.yml:compose.local.yml:compose.nvidia.yml',
    );
  });

  it('--checkでは待たず、合図も置かない', () => {
    workerRunning({ changed: true });
    run(['--check']);
    expect(drainCall()).toBeUndefined();
  });

  it('全録を再作成する更新でも、workerが変わらなければ変換は待たない', () => {
    workerRunning();
    put('built-layers', 'layersB\n');
    run(['--include-recording']);
    expect(recreatedA()).toBe(true);
    expect(drainCall()).toBeUndefined();
  });
});

describe('更新の印（全録を再作成する前に、録りこぼしの確認のために置く）', () => {
  let marks: string;
  const markFiles = () => (existsSync(marks) ? readdirSync(marks) : []);

  beforeEach(() => {
    put('built-layers', 'layersB\n');
    marks = join(root, 'mirakc-a-state');
    mkdirSync(marks, { recursive: true });
  });

  it('再作成する前に、状態ディレクトリへrestart-*-update.resultを置く', () => {
    const r = run(['--include-recording'], '', {
      UPDATE_MIRAKC_STATE_DIR: marks,
      MARKDIR: marks,
    });
    expect(r.status).toBe(0);
    expect(recreatedA()).toBe(true);
    const files = markFiles();
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^restart-\d+-update\.result$/);
    const text = readFileSync(join(marks, files[0] ?? ''), 'utf8');
    expect(text).toContain('reason=update\n');
    expect(text).toMatch(/^at=\d+$/m);
    expect(text).toContain('message=更新のコマンドで全録を再作成した');
    // 作り直す時点で、印は置かれていた
    expect(readFileSync(join(fake, 'marks-at-up'), 'utf8')).toContain('-update.result');
    // 一時ファイルは残らない
    expect(files.some((f) => f.endsWith('.tmp'))).toBe(false);
    // 印をコンテナの中から置いていない（チューナー別のmirakcの一覧を読む docker exec cat は別）
    expect(called(/^docker exec -i /)).toBe(false);
  });

  it('状態ディレクトリは、動作しているコンテナのマウントから確認する', () => {
    put('mount-source', `${marks}\n`);
    const r = run(['--include-recording'], '', { MARKDIR: marks });
    expect(r.status).toBe(0);
    expect(markFiles()).toHaveLength(1);
  });

  it('作り直さないとき（変更なし、yesと答えない）は置かない', () => {
    put('built-layers', 'layersA\n');
    run(['--include-recording'], '', { UPDATE_MIRAKC_STATE_DIR: marks });
    expect(markFiles()).toEqual([]);
    put('built-layers', 'layersB\n');
    run([], 'no\n', { UPDATE_MIRAKC_STATE_DIR: marks });
    expect(markFiles()).toEqual([]);
    run(['--check', '--include-recording'], '', { UPDATE_MIRAKC_STATE_DIR: marks });
    expect(markFiles()).toEqual([]);
  });

  it('全録のコンテナが未作成なら（中断するものがないため）置かない', () => {
    rmSync(join(fake, 'cid'));
    run(['--include-recording'], '', { UPDATE_MIRAKC_STATE_DIR: marks });
    expect(markFiles()).toEqual([]);
    // 印をコンテナの中から置いていない（チューナー別のmirakcの一覧を読む docker exec cat は別）
    expect(called(/^docker exec -i /)).toBe(false);
  });

  it('ホストの状態ディレクトリに書けなければ、動作しているコンテナの中から置く', () => {
    const r = run(['--include-recording'], '', {
      UPDATE_MIRAKC_STATE_DIR: join(root, 'missing'),
    });
    expect(r.status).toBe(0);
    expect(called(/^docker exec -i cid-original sh -c /)).toBe(true);
    expect(readFileSync(join(fake, 'exec-input'), 'utf8')).toContain('reason=update');
    expect(recreatedA()).toBe(true);
  });

  it('どちらでも置けなければ警告するが、更新は続ける（終了コード2）', () => {
    put('fail-exec', '');
    const r = run(['--include-recording'], '', {
      UPDATE_MIRAKC_STATE_DIR: join(root, 'missing'),
    });
    expect(r.status).toBe(2);
    expect(r.out).toContain('更新の印を全録の状態ディレクトリに配置できませんでした');
    expect(recreatedA()).toBe(true);
  });
});

describe('画面の口が変更されたとき（普通のサーバーにした更新。docs/design/plain-server.md §10）', () => {
  const FAKE_TAILSCALE = `#!/bin/sh
echo "tailscale $*" >> "$FAKE/calls.log"
case "$1" in
  serve)
    case "$2" in
      status) cat "$FAKE/serve-status" ;;
      *) [ -f "$FAKE/fail-serve" ] && exit 1; echo "https://vm.example.ts.net (tailnet only) proxy $4" > "$FAKE/serve-status" ;;
    esac ;;
esac
exit 0
`;
  beforeEach(() => {
    writeFileSync(join(root, 'bin', 'tailscale'), FAKE_TAILSCALE);
    chmodSync(join(root, 'bin', 'tailscale'), 0o755);
    put('web-port-before', '127.0.0.1:3000\n');
    put('web-port-after', '0.0.0.0:8730\n[::]:8730\n');
    put(
      'serve-status',
      'https://vm.example.ts.net (tailnet only)\n|-- / proxy http://127.0.0.1:3000\n',
    );
  });

  it('tailscale serveの向け先を新しいポートに替え、LANの開き方を知らせる', () => {
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).toContain('画面の口が変更されました（127.0.0.1:3000 → 0.0.0.0:8730）');
    expect(r.out).toMatch(/http:\/\/[^ ]+:8730\/ でアクセスできます/);
    expect(called(/^tailscale serve --bg --https=443 http:\/\/127\.0\.0\.1:8730$/)).toBe(true);
    expect(r.out).toContain('http://127.0.0.1:8730 に替えました');
  });

  it('替えられなければ、実行するコマンドを示して警告する（更新は完了）', () => {
    put('fail-serve', '');
    // sudoはパスワードを聞ける端末のときのみ（試験は端末なし）
    const r = run();
    expect(r.out).toContain('sudo tailscale serve --bg --https=443 http://127.0.0.1:8730');
    expect(r.status).toBe(2);
  });

  it('tailscale serveが古いポートに向いていなければ触れない', () => {
    put('serve-status', 'No serve config\n');
    run();
    expect(called(/^tailscale serve --bg/)).toBe(false);
  });

  it('口が変わらなければ何も言わない', () => {
    put('web-port-before', '0.0.0.0:8730\n');
    const r = run();
    expect(r.out).not.toContain('画面の口が変更されました');
    expect(called(/^tailscale serve --bg/)).toBe(false);
  });

  it('使用されなくなった.envの項目を知らせる（値は表示しない）', () => {
    writeFileSync(
      join(deploy, '.env'),
      'MIRUNE_WEB_PORT=3000\nMIRUNE_PROXY_SECRET=very-secret\nPOSTGRES_PASSWORD=x\n',
    );
    const r = run();
    expect(r.out).toContain(
      '使用されなくなりました。削除してかまいません：MIRUNE_WEB_PORT MIRUNE_PROXY_SECRET',
    );
    expect(r.out).not.toContain('very-secret');
  });
});

describe('全録のチューナー別のmirakcの形への移行（docs/design/timeshift-hot-change.md §4.10）', () => {
  const single = () => {
    put('layout-status', 'setting=single\nrunning=single\n');
  };
  const index = (re: RegExp) => calls().findIndex((l) => re.test(l));

  it('1プロセスの形でも、移行を選ばなければ作り直さず、移さない', () => {
    single();
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).toContain('全録は、まだチューナーごとの形ではありません');
    expect(r.out).toContain('--migrate-timeshift');
    expect(recreatedA()).toBe(false);
    expect(called(/mirakc migrate --step prepare/)).toBe(false);
    expect(r.out).toContain('全録：2局すべてが録画中です');
  });

  it('--include-recordingのみでは移さない（確認も出さない）', () => {
    single();
    put('built-layers', 'layersB\n');
    const r = run(['--include-recording']);
    expect(r.status).toBe(0);
    expect(recreatedA()).toBe(true);
    expect(r.out).not.toContain('全録をチューナーごとの形に移しますか');
    expect(called(/mirakc migrate --step prepare/)).toBe(false);
    expect(called(/--force-recreate/)).toBe(false);
  });

  it('--migrate-timeshiftなら、変更がなくても再作成して移す。準備は再作成の前、確認は後', () => {
    single();
    const r = run(['--migrate-timeshift']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('すべての局の録画が1回、数秒から約85秒中断します');
    expect(r.out).toContain('全録をチューナーごとの形に移しました');
    const prepare = index(/mirakc migrate --step prepare/);
    const up = index(/^docker compose .*\bup\b.*--force-recreate.* mirakc-a\b/);
    const commit = index(/mirakc migrate --step commit/);
    expect(prepare).toBeGreaterThan(-1);
    expect(up).toBeGreaterThan(prepare);
    expect(commit).toBeGreaterThan(up);
    // 移行は本体（web、worker）の作り直しとマイグレーションのあと
    expect(prepare).toBeGreaterThan(index(/ run --rm --no-deps db-migrate/));
  });

  it('全録を再作成すると答えたあと、移すかを確認する。yesなら移し、それ以外は再作成するのみ', () => {
    single();
    put('built-layers', 'layersB\n');
    let r = run([], 'yes\nyes\n');
    expect(r.status).toBe(0);
    expect(r.out).toContain('全録をチューナーごとの形に移しますか？');
    expect(r.out).toContain('移すための中断は、この再作成の1回のみです');
    expect(called(/mirakc migrate --step commit/)).toBe(true);

    put('calls.log', '');
    put('built-layers', 'layersC\n');
    r = run([], 'yes\nno\n');
    expect(r.status).toBe(0);
    expect(r.out).toContain('移しません。あとで移すときは、--migrate-timeshift');
    expect(recreatedA()).toBe(true);
    expect(called(/mirakc migrate --step prepare/)).toBe(false);
  });

  it('チューナー別のmirakcの形の設定を作れなければ、全録を作り直さずに中止する', () => {
    single();
    put('fail-prepare', '');
    const r = run(['--migrate-timeshift']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('全録は再作成せずに中止しました（録画は中断していません）');
    expect(recreatedA()).toBe(false);
  });

  it('再作成したあとチューナー別のmirakcの形に移っていなければ（1プロセスの形に戻った）、警告して終了コード2', () => {
    single();
    put('fail-commit', '');
    const r = run(['--migrate-timeshift']);
    expect(r.status).toBe(2);
    expect(r.out).toContain(
      '全録をチューナーごとの形に移せませんでした。全録は前の形のまま動作しています',
    );
  });

  it('すでにチューナー別のmirakcの形なら移さない', () => {
    put('layout-status', 'setting=shards\nrunning=shards\n');
    const r = run(['--migrate-timeshift']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('全録はすでにチューナーごとの形です');
    expect(recreatedA()).toBe(false);
  });

  it('チューナー別のmirakcの形なら、チューナー別のmirakcごとのポートの録画器をまとめて確認する', () => {
    put('layout', 't1\t40780\nt3\t40781\n');
    const r = run();
    expect(r.status).toBe(0);
    // 差し替えのcurlはどのチューナー別のmirakcにも2局を返すので、合わせて4局
    expect(r.out).toContain('全録：4局すべてが録画中です');
  });
});

describe('更新のあとの、古いイメージとビルドキャッシュの整理', () => {
  const rmLog = () =>
    existsSync(join(fake, 'image-rm.log'))
      ? readFileSync(join(fake, 'image-rm.log'), 'utf8').split('\n').filter(Boolean)
      : [];
  const builderLog = () =>
    existsSync(join(fake, 'builder-env.log'))
      ? readFileSync(join(fake, 'builder-env.log'), 'utf8').split('\n').filter(Boolean)
      : [];

  beforeEach(() => {
    put('project-containers', 'proj-1\nproj-2\n');
    put('project-images', 'sha256:cur\n');
    put('image-ls', 'sha256:cur\nsha256:old1\nsha256:old2\nsha256:tagged\n');
    put('mirakc-tag-id', 'sha256:tagged\n');
    put('docker-root', `${root}\n`);
    // workerのコンテナの状態は別の試験で使う。ここでは本体をweb・mirakc-bのみにする
    put('services', 'postgres\nredis\ndb-migrate\nweb\nmirakc-b\n');
  });

  it('動作しているイメージとcomposeのタグのイメージを残し、使用していない古いものとビルドキャッシュを整理て、1行で知らせる', () => {
    // 1つめは作る前の空きの確認、2つめ・3つめは整理の前後
    put('df-seq', '100000000\n100000000\n130000000\n');
    const r = run();
    expect(r.status).toBe(0);
    expect(rmLog()).toEqual(['sha256:old1', 'sha256:old2']);
    expect(called(/^docker builder prune -f --max-used-space 10GB$/)).toBe(true);
    expect(r.out).toContain(
      '使用していない古いイメージ2個とビルドキャッシュを整理し、空きが約28.6 GB増えました。',
    );
    // 全部のコンテナが動いたのを確かめたあと（本体の作り直しと確認のあと）に行う
    const log = calls();
    const idx = (re: RegExp) => log.findIndex((l) => re.test(l));
    expect(idx(/^docker image rm /)).toBeGreaterThan(idx(/ up .*--no-deps .*web/));
  });

  it('古いイメージがないときは「0個」と言わず、ビルドキャッシュを整理たことのみを知らせる', () => {
    put('image-ls', 'sha256:keep\n');
    put('project-images', 'sha256:keep\n');
    put('df-seq', '100000000\n100000000\n120000000\n');
    const r = run();
    expect(r.status).toBe(0);
    expect(rmLog()).toEqual([]);
    expect(r.out).toContain('ビルドキャッシュを整理し、空きが約19.1 GB増えました。');
    expect(r.out).not.toContain('0個');
  });

  it('~/.docker/buildxの権限に左右されないよう、空の設定の置き場（BUILDX_CONFIG）でビルドキャッシュを整理する', () => {
    run();
    const env = builderLog();
    expect(env).toHaveLength(1);
    expect(env[0]).toMatch(/^BUILDX_CONFIG=\/.+/);
    expect(env[0]).not.toContain('.docker');
  });

  it('1つ前のバージョンのイメージは残し、その前のものは次の更新で整理する', () => {
    put('image-ls', 'sha256:prevA\nsha256:newB\nsha256:old\n');
    put('project-images', 'sha256:prevA\n');
    put('project-images-after', 'sha256:newB\n');
    run();
    expect(rmLog()).toEqual(['sha256:old']);
    expect(readFileSync(join(state, 'previous-images'), 'utf8')).toBe('sha256:prevA\n');

    // 変更のない更新では、1つ前を動かさない（prevAを残したまま）
    rmSync(join(fake, 'image-rm.log'));
    rmSync(join(fake, 'web-up'));
    put('project-images', 'sha256:newB\n');
    rmSync(join(fake, 'project-images-after'));
    run();
    expect(rmLog()).toEqual(['sha256:old']);
    expect(readFileSync(join(state, 'previous-images'), 'utf8')).toBe('sha256:prevA\n');

    // さらに新しくなると、1つ前はnewBになり、prevAは片づく
    rmSync(join(fake, 'image-rm.log'));
    rmSync(join(fake, 'web-up'));
    put('image-ls', 'sha256:prevA\nsha256:newB\nsha256:newC\n');
    put('project-images-after', 'sha256:newC\n');
    run();
    expect(rmLog()).toEqual(['sha256:prevA']);
    expect(readFileSync(join(state, 'previous-images'), 'utf8')).toBe('sha256:newB\n');
  });

  describe('復元の記録のイメージ（docs/design/release-update.md §8.3）', () => {
    const tags = () => calls().filter((l) => l.startsWith('docker tag '));

    beforeEach(() => {
      mkdirSync(join(deploy, '.install-state'), { recursive: true });
      writeFileSync(join(deploy, '.install-state', 'version'), '0.12.3\n');
      put('web-tag-id', 'sha256:a1\n');
      put('web-tag-id-after', 'sha256:b2\n');
      put('project-images', 'sha256:a1\n');
      put('project-images-after', 'sha256:b2\n');
      put('image-ls', 'sha256:a1\nsha256:b2\nsha256:c3\n');
      put(
        'config-all',
        'services:\n  web:\n    image: mirune-web:dev\n  mirakc-a:\n    image: mirune-mirakc:dev\n',
      );
    });

    it('作り直す前に、元のイメージに控えのタグを付け、整理のあとも残す', () => {
      expect(run().status).toBe(0);
      expect(readFileSync(join(state, 'previous-release'), 'utf8')).toContain(
        'image=mirune-web:dev sha256:a1\n',
      );
      // buildの前に付ける（composeのタグが新しいイメージへ移る前）
      const log = calls();
      const tag = log.indexOf('docker tag sha256:a1 mirune-web:prev-dev');
      expect(tag).toBeGreaterThanOrEqual(0);
      expect(tag).toBeLessThan(log.findIndex((l) => /^docker compose .*\bbuild\b/.test(l)));
      expect(rmLog()).toEqual(['sha256:c3']);
      // mirakcのイメージには、控えのタグを付けない
      expect(tags().some((l) => l.includes('mirune-mirakc'))).toBe(false);
    });

    it('バージョンの変わらない更新（全録のみの再作成など）のあとも、1つ前のバージョンのイメージを残し、控えのタグを戻す', () => {
      expect(run().status).toBe(0);
      // 同じバージョン（0.12.4）で、もう一度イメージが変わる更新。previous-imagesはb2に変わるが、復元の記録（a1）は残る
      writeFileSync(join(root, 'package.json'), '{\n  "version": "0.12.4"\n}\n');
      writeFileSync(join(deploy, '.install-state', 'version'), '0.12.4-dev\n');
      rmSync(join(fake, 'web-up'));
      rmSync(join(fake, 'image-rm.log'));
      put('calls.log', '');
      put('web-tag-id', 'sha256:b2\n');
      put('web-tag-id-after', 'sha256:d4\n');
      put('project-images', 'sha256:b2\n');
      put('project-images-after', 'sha256:d4\n');
      put('image-ls', 'sha256:a1\nsha256:b2\nsha256:d4\n');
      expect(run().status).toBe(0);
      expect(readFileSync(join(state, 'previous-images'), 'utf8')).toBe('sha256:b2\n');
      expect(readFileSync(join(state, 'previous-release'), 'utf8')).toContain(
        'image=mirune-web:dev sha256:a1\n',
      );
      expect(rmLog()).not.toContain('sha256:a1');
      // 始めにこの更新の前のイメージ（b2）へ移した控えのタグを、終わりに復元の記録のイメージ（a1）へ戻す
      expect(tags()).toEqual([
        'docker tag sha256:b2 mirune-web:prev-dev',
        'docker tag sha256:a1 mirune-web:prev-dev',
      ]);
    });

    it('復元の記録にない控えのタグ（2つ前のバージョン）を外す。残すイメージに付いた控えのタグは外さない', () => {
      put(
        'prev-tags',
        'mirune-web:prev-dev sha256:a1\nmirune-worker:prev-cpu sha256:c3\nmirune-guard:prev-dev sha256:b2\n',
      );
      expect(run().status).toBe(0);
      expect(rmLog()).toContain('mirune-worker:prev-cpu');
      expect(rmLog()).not.toContain('mirune-web:prev-dev');
      // 動作しているイメージ（b2）に付いたものは外さない（名前が1つのみなら、イメージごと消えるため）
      expect(rmLog()).not.toContain('mirune-guard:prev-dev');
    });

    it('途中で停止した更新のやり直しでは、前の記録のイメージを書き足さない（復元は最初の更新の前に戻す）', () => {
      writeFileSync(
        join(state, 'previous-release.new'),
        'version=0.12.3\nsource=tar:/x/source-0.12.3.tar.gz\nimage=mirune-web:dev sha256:a0\n',
      );
      expect(run([], '', { MIRUNE_UPDATE_PARENT: 'self-update' }).status).toBe(0);
      const text = readFileSync(join(state, 'previous-release'), 'utf8');
      expect(text.match(/^image=/gm)).toHaveLength(1);
      expect(text).toContain('image=mirune-web:dev sha256:a0\n');
    });
  });

  it('消せなかったイメージ（使用しているコンテナがある）は数えず、更新は成功する', () => {
    put('image-rm-fail', 'sha256:old1\n');
    put('df-seq', '100000000\n100000000\n100000000\n');
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).toContain('使用していない古いイメージ1個とビルドキャッシュを整理しました。');
  });

  it('整理に失敗しても、更新は成功として終える（注意を出すだけ。終了コードは0）', () => {
    put('fail-builder', '');
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).toContain('注意：ビルドキャッシュを整理できませんでした（更新は完了しています）');
    expect(r.out).toContain('docker builder prune -f --max-used-space 10GB');
    expect(r.out).toContain('更新が完了しました。');
    expect(r.out).not.toContain('更新は完了しましたが');
  });

  it('--keep-imagesなら、イメージもビルドキャッシュも整理ない', () => {
    const r = run(['--keep-images']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('--keep-imagesが指定されているため、整理しません');
    expect(rmLog()).toEqual([]);
    expect(called(/builder prune/)).toBe(false);
    // 1つ前のバージョンの記録は、片づけなくても更新する
    expect(called(/^docker image ls /)).toBe(false);
  });

  it('動作していないコンテナがあれば、イメージは整理ない（更新の結果は変えない）', () => {
    put('not-running', '');
    const r = run();
    expect(r.out).toContain('動作していないコンテナがあるため、整理しません');
    expect(rmLog()).toEqual([]);
  });

  it('イメージを作ったあとで更新が失敗したときは、イメージは消さず、ビルドキャッシュのみ上限まで減らす', () => {
    put('fail-up', '');
    expect(run().status).not.toBe(0);
    expect(called(/image rm/)).toBe(false);
    expect(called(/^docker builder prune -f --max-used-space 10GB$/)).toBe(true);
    expect(called(/builder prune -af/)).toBe(false);
  });

  it('--keep-imagesなら、失敗したときもビルドキャッシュを整理ない', () => {
    put('fail-up', '');
    expect(run(['--keep-images']).status).not.toBe(0);
    expect(called(/builder prune/)).toBe(false);
  });

  it('--checkのときは、整理ない', () => {
    run(['--check']);
    expect(called(/image rm|builder prune/)).toBe(false);
  });

  it('動作しているMiruneのイメージを確認できないときは、イメージを消さない', () => {
    rmSync(join(fake, 'project-containers'));
    const r = run();
    expect(r.status).toBe(0);
    expect(rmLog()).toEqual([]);
  });

  it('ビルドキャッシュの上限はUPDATE_CACHE_MAXで変えられる。形が違えば失敗する', () => {
    run([], '', { UPDATE_CACHE_MAX: '500MB' });
    expect(called(/^docker builder prune -f --max-used-space 500MB$/)).toBe(true);
    const r = run([], '', { UPDATE_CACHE_MAX: 'abc' });
    expect(r.status).toBe(1);
    expect(r.out).toContain('UPDATE_CACHE_MAX');
  });

  it('古いDockerでは--keep-storageに切り替える。手動で打つコマンドの案内も合わせる', () => {
    put('builder-help', '      --keep-storage bytes   Amount of disk space to keep for cache\n');
    run();
    expect(called(/^docker builder prune -f --keep-storage 10GB$/)).toBe(true);
    expect(called(/--max-used-space 10GB$/)).toBe(false);
    put('fail-builder', '');
    expect(run().out).toContain('docker builder prune -f --keep-storage 10GB');
  });

  it('以前のUPDATE_CACHE_KEEPを書いた人は、上限に加えて、その期間より古いビルドキャッシュも削除する', () => {
    expect(called(/--filter until=/)).toBe(false);
    run([], '', { UPDATE_CACHE_KEEP: '30d' });
    expect(called(/^docker builder prune -f --max-used-space 10GB$/)).toBe(true);
    expect(called(/^docker builder prune -f --filter until=30d$/)).toBe(true);
    const r = run([], '', { UPDATE_CACHE_KEEP: 'abc' });
    expect(r.status).toBe(1);
    expect(r.out).toContain('UPDATE_CACHE_KEEP');
  });

  describe('作る前の空きの確認（足りなければ整理する）', () => {
    it('空きが20 GB以上なら、作る前には整理ない', () => {
      put('df-seq', '30000000\n100000000\n100000000\n');
      const r = run();
      expect(r.status).toBe(0);
      expect(r.out).not.toContain('20 GBに不足');
      expect(called(/image prune/)).toBe(false);
    });

    it('足りなければ、名前のないMiruneのイメージとビルドキャッシュ（上限まで）を整理して、作る', () => {
      put('df-seq', '18000000\n40000000\n40000000\n40000000\n');
      const r = run();
      expect(r.status).toBe(0);
      expect(r.out).toContain('Dockerの保存場所の空きが約17.2 GBで、20 GBに不足しているため');
      expect(r.out).toContain('整理して、空きが約38.1 GBになりました。');
      expect(
        called(/^docker image prune -f --filter label=com.docker.compose.project=mirune$/),
      ).toBe(true);
      expect(called(/builder prune -af/)).toBe(false);
      // 整理は作る前
      const log = calls();
      const idx = (re: RegExp) => log.findIndex((l) => re.test(l));
      expect(idx(/^docker image prune /)).toBeLessThan(idx(/ build /));
    });

    it('上限まで減らしても足りなければ、使われていないビルドキャッシュをすべて消す', () => {
      put('df-seq', '18000000\n19000000\n40000000\n40000000\n40000000\n');
      const r = run();
      expect(r.status).toBe(0);
      expect(called(/^docker builder prune -af$/)).toBe(true);
    });

    it('整理しても足りなければ、何も作らずに中止し、内訳を出す。全録には触れない', () => {
      put('df-seq', '18000000\n18500000\n19000000\n');
      put('system-df', 'Images|21.5GB|19GB (88%)\nBuild Cache|0B|0B\n');
      const r = run();
      expect(r.status).toBe(1);
      expect(r.out).toContain('20 GBに不足しています');
      expect(r.out).toContain('内訳は、イメージが約20.0 GB、ビルドキャッシュが約0 KBで');
      expect(called(/ build /)).toBe(false);
      expect(r.out).toContain('全録（mirakc-a）は、この更新では再作成していません。');
    });
  });

  it('使い方の説明に--keep-imagesを書く', () => {
    const r = run(['--help']);
    expect(r.out).toContain('--keep-images');
  });
});

describe('音声の文字起こし（asr。docs/design/transcript-search.md §7.1）', () => {
  const modelsDir = () => join(root, 'ssd', 'asr-models');

  beforeEach(() => {
    put('services', 'postgres\nredis\ndb-migrate\nweb\nworker\nmirakc-b\nasr\n');
    writeFileSync(
      join(deploy, '.env'),
      `MIRUNE_DB_DIR=${join(root, 'ssd')}\nCOMPOSE_PROFILES=managed-b,asr\n`,
    );
  });

  it('導入している環境では、asrも本体と同じ流れで再作成して起こし、帯域を絞れない旨を案内する。全録は触れない', () => {
    mkdirSync(modelsDir(), { recursive: true });
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).toContain('帯域を制限できない');
    const up = calls().find((l) => / up .*--no-deps .*web/.test(l)) ?? '';
    expect(up).toMatch(/\basr\b/);
    expect(up).toContain('--wait');
    expect(recreatedA()).toBe(false);
  });

  it('モデルの置き場がなければ、Dockerに作らせず、buildの前に停止する（rootの所有者になるため）', () => {
    const r = run();
    expect(r.status).toBe(1);
    expect(r.out).toContain('install.sh --reconfigure');
    expect(called(/ build\b/)).toBe(false);
  });

  it('導入していない環境（asrのサービスがない）では、何も案内せず、置き場も見ない', () => {
    put('services', 'postgres\nredis\ndb-migrate\nweb\nworker\nmirakc-b\n');
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).not.toContain('帯域を制限できない');
    expect(called(/\basr\b/)).toBe(false);
  });
});

describe('作成するときの入力の指紋が同じなら、作り直さない', () => {
  const lib = (script: string) =>
    spawnSync('sh', ['-c', `. "${join(here, 'lib.sh')}"; ${script}`], {
      encoding: 'utf8',
    }).stdout.trim();
  const touch = (path: string, text = 'x') => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const webHash = () => lib(`web_build_hash "${root}"`);
  const workerHash = () => lib(`worker_build_hash "${root}"`);
  const mirakcHash = () => lib(`mirakc_build_hash "${join(deploy, 'mirakc')}"`);
  const label = (image: string, hash: string) => {
    put(`label-${image}`, `${hash}\n`);
  };
  const buildCalled = (svc: string) =>
    called(new RegExp(`^docker compose (.* )?build( .*)? ${svc}( |$)`));

  beforeEach(() => {
    for (const f of [
      '.dockerignore',
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'tsconfig.base.json',
      'THIRD_PARTY.md',
      'THIRD_PARTY_LICENSES.txt',
      'LICENSE',
      'apps/web/package.json',
      'apps/web/src/a.ts',
      'apps/worker/package.json',
      'apps/worker/src/a.ts',
      'packages/shared/src/a.ts',
      'deploy/vendor/css.tgz',
      'deploy/web/Dockerfile',
      'deploy/worker/Dockerfile',
      'deploy/windows/lib.ps1',
      'deploy/mirakc/Dockerfile',
      'deploy/tuner-pc/config.sh',
      'deploy/update/lib.sh',
    ])
      touch(f);
  });

  it('buildの前に、表示用のバージョンを渡す', () => {
    writeFileSync(join(root, 'package.json'), '{\n  "version": "0.12.0"\n}\n');
    expect(run().status).toBe(0);
    expect(readFileSync(join(fake, 'app-version.log'), 'utf8')).toContain(
      'MIRUNE_APP_VERSION=0.12.0-dev\n',
    );
  });

  it('更新のあとで、インストーラーのバージョンの記録を書き直す。記録の場所がなければ作らない', () => {
    writeFileSync(join(root, 'package.json'), '{\n  "version": "0.12.0"\n}\n');
    expect(run().status).toBe(0);
    expect(existsSync(join(deploy, '.install-state'))).toBe(false);
    mkdirSync(join(deploy, '.install-state'), { recursive: true });
    writeFileSync(join(deploy, '.install-state', 'version'), 'old\n');
    expect(run().status).toBe(0);
    expect(readFileSync(join(deploy, '.install-state', 'version'), 'utf8')).toBe('0.12.0-dev\n');
  });

  it('.envにMIRUNE_VERSIONがあれば、何も作らずに中止する', () => {
    writeFileSync(join(deploy, '.env'), 'MIRUNE_VERSION=v1\n');
    const r = run();
    expect(r.status).toBe(1);
    expect(r.out).toContain('MIRUNE_VERSION');
    expect(called(/ (build|up)\b/)).toBe(false);
  });

  it('web・worker・mirakcの指紋がすべてラベルと同じなら、どれも作らない', () => {
    label('mirune-web:dev', webHash());
    label('mirune-worker:cpu', workerHash());
    label('mirune-mirakc:dev', mirakcHash());
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).toContain('webは、作成するときの入力が変わっていないため、再作成しません。');
    expect(r.out).toContain('workerは、作成するときの入力が変わっていないため、再作成しません。');
    expect(r.out).toContain('mirakc-aは、作成するときの入力が変わっていないため、再作成しません。');
    expect(called(/ build\b/)).toBe(false);
    expect(recreatedA()).toBe(false);
  });

  it('1つだけ違えば、そのサービスだけ作成する', () => {
    label('mirune-web:dev', webHash());
    label('mirune-worker:cpu', 'old');
    label('mirune-mirakc:dev', mirakcHash());
    run();
    expect(buildCalled('worker')).toBe(true);
    expect(buildCalled('web')).toBe(false);
    expect(buildCalled('mirakc-a')).toBe(false);
  });

  it('入力のファイルが変更されると指紋が変更され、試験とnode_modulesでは変更されない', () => {
    const before = webHash();
    touch('apps/web/src/a.test.ts');
    touch('apps/web/node_modules/x/index.js');
    touch('apps/web/.next/x.js');
    expect(webHash()).toBe(before);
    touch('apps/web/src/a.ts', 'changed');
    expect(webHash()).not.toBe(before);
    expect(workerHash()).toMatch(/^[0-9a-f]{64}$/);
  });

  it('ラベルがない、イメージがない、--rebuildのときは作成する', () => {
    label('mirune-web:dev', webHash());
    label('mirune-worker:cpu', workerHash());
    label('mirune-mirakc:dev', mirakcHash());
    run(['--rebuild']);
    expect(buildCalled('web')).toBe(true);
    expect(buildCalled('mirakc-a')).toBe(true);
    put('calls.log', '');
    rmSync(join(fake, 'label-mirune-web:dev'));
    run();
    expect(buildCalled('web')).toBe(true);
    expect(buildCalled('worker')).toBe(false);
  });

  it('見張り（guard）も、deploy/storage・deploy/libが変われば作成し、同じなら作成しない', () => {
    put('services', 'postgres\nredis\ndb-migrate\nweb\nworker\nguard\n');
    touch('deploy/storage/guard.sh');
    touch('deploy/lib/disks.sh');
    const guardHash = () => lib(`guard_build_hash "${root}"`);
    label('mirune-web:dev', webHash());
    label('mirune-worker:cpu', workerHash());
    label('mirune-mirakc:dev', mirakcHash());
    label('mirune-guard:dev', 'old');
    run();
    expect(buildCalled('guard')).toBe(true);
    expect(buildCalled('web')).toBe(false);
    put('calls.log', '');
    label('mirune-guard:dev', guardHash());
    const r = run();
    expect(r.out).toContain('guardは、作成するときの入力が変わっていないため、再作成しません。');
    expect(buildCalled('guard')).toBe(false);
    const before = guardHash();
    touch('deploy/lib/disks.sh', 'changed');
    expect(guardHash()).not.toBe(before);
    put('calls.log', '');
    run();
    expect(buildCalled('guard')).toBe(true);
  });

  it('入力のパスが足りず指紋を計算できないときも、作成する', () => {
    rmSync(join(root, 'apps'), { recursive: true });
    label('mirune-web:dev', '');
    expect(webHash()).toBe('');
    run();
    expect(buildCalled('web')).toBe(true);
  });
});

describe('画面からの更新とself-update.shのための追加（docs/design/release-update.md §6.2）', () => {
  /** UPDATE_PROGRESS_FD=3 をファイルに向けて実行し、進み具合の行を返す */
  function runWithProgress(args: string[] = [], extra: Record<string, string> = {}) {
    const file = join(root, 'progress.jsonl');
    const r = spawnSync(
      'sh',
      ['-c', 'exec 3>"$PROGRESS_FILE"; exec sh "$@"', 'sh', updateSh, ...args],
      {
        encoding: 'utf8',
        input: '',
        env: envFor({ UPDATE_PROGRESS_FD: '3', PROGRESS_FILE: file, ...extra }),
      },
    );
    const lines = readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { step: string; state: string; label?: string; code?: number });
    return { status: r.status, out: r.stdout + r.stderr, lines };
  }

  it('進み具合を、固定の鍵を持つ1行のJSONで書く（開始・完了・警告・終わり）', () => {
    put('live-restore', 'false\n');
    const r = runWithProgress();
    expect(r.status).toBe(2);
    const keys = r.lines.filter((l) => l.state === 'done').map((l) => l.step);
    expect(keys).toEqual(
      expect.arrayContaining([
        'prereq',
        'recording-state',
        'build',
        'recording-judge',
        'stores',
        'db-migrate',
        'recreate',
        'config-b',
        'verify',
        'cleanup',
      ]),
    );
    expect(r.lines).toContainEqual(expect.objectContaining({ step: 'build', state: 'running' }));
    const warning = r.lines.find((l) => l.step === 'prereq' && l.state === 'warning');
    expect(warning?.label).toContain('live-restore');
    expect(r.lines.at(-1)).toEqual({ step: 'end', state: 'warning', code: 2, lastStep: 'cleanup' });
    // 画面の表示も出る
    expect(r.out).toContain('== 前提の確認');
  });

  it('失敗した場所を、終わりの行に書く。self-update.shの子のときは終わりの行を書かない', () => {
    put('fail-up', '');
    let r = runWithProgress();
    expect(r.status).not.toBe(0);
    expect(r.lines.at(-1)).toMatchObject({ step: 'end', state: 'failed', lastStep: 'recreate' });
    r = runWithProgress([], { MIRUNE_UPDATE_PARENT: 'self-update' });
    expect(r.lines.some((l) => l.step === 'end')).toBe(false);
  });

  it('変換の完了の待機の間は、変換中の番組の数と残りの目安を書く（管理コマンドupdate info）', () => {
    put('worker-cid', 'worker-cid-1\n');
    put('worker-running-image', 'sha256:w1\n');
    put('worker-built-image', 'sha256:w2\n');
    put('worker-running-hash', 'wh1\n');
    put('worker-current-hash', 'wh1\n');
    put('drain-sleep', '2\n');
    put(
      'update-info',
      '{"convert":{"active":2,"queued":1,"etaSec":1500.4},"playback":{"active":0},"reserveRecording":false,"migrations":{"applied":3},"backup":{"available":true}}\n',
    );
    const r = runWithProgress([], { UPDATE_WAIT_INFO_EVERY: '1' });
    expect(r.status, r.out).toBe(0);
    expect(r.lines).toContainEqual({
      step: 'convert-wait',
      state: 'waiting',
      active: 2,
      etaSec: 1500,
    });
  });

  it('UPDATE_PROGRESS_FDがなければ、今と同じ表示のみ', () => {
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).not.toContain('"step"');
  });

  it('終わりの結果を残す。コンテナに触れる前（build）の失敗はchanged=0、そのあとの失敗はchanged=1', () => {
    put('fail-build', '');
    expect(run().status).not.toBe(0);
    expect(readFileSync(join(state, 'last-result'), 'utf8')).toMatch(
      /^code=1\nstep=build\nchanged=0\n/,
    );
    rmSync(join(fake, 'fail-build'));
    put('fail-up', '');
    expect(run().status).not.toBe(0);
    expect(readFileSync(join(state, 'last-result'), 'utf8')).toMatch(
      /^code=1\nstep=recreate\nchanged=1\n/,
    );
    rmSync(join(fake, 'fail-up'));
    expect(run().status).toBe(0);
    expect(readFileSync(join(state, 'last-result'), 'utf8')).toMatch(
      /^code=0\nstep=cleanup\nchanged=1\n/,
    );
  });

  it('更新の全体で、BUILDX_CONFIGを .update-state/buildx に向ける（設定があればそれを使用する）', () => {
    expect(run().status).toBe(0);
    expect(readFileSync(join(fake, 'build-env.log'), 'utf8')).toContain(
      `BUILDX_CONFIG=${join(state, 'buildx')}\n`,
    );
    expect(existsSync(join(state, 'buildx'))).toBe(true);
    put('build-env.log', '');
    run([], '', { BUILDX_CONFIG: join(root, 'mybuildx') });
    const log = readFileSync(join(fake, 'build-env.log'), 'utf8').split('\n').filter(Boolean);
    expect(log.length).toBeGreaterThan(0);
    for (const line of log) expect(line).toBe(`BUILDX_CONFIG=${join(root, 'mybuildx')}`);
  });

  it('標準入力が端末でない（/dev/null）ときは、全録に変更があっても再作成しない', () => {
    put('built-layers', 'layersB\n');
    const r = spawnSync('sh', [updateSh], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: envFor(),
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('全録は再作成しません');
    expect(recreatedA()).toBe(false);
    // 画面からの更新は、残った全録の更新をこの記録で知る（docs/design/release-update.md §7.2）
    expect(readFileSync(join(state, 'last-result'), 'utf8')).toContain(
      'recording_recreated=0\nrecording_pending=1\n',
    );
  });

  it('全録に変更がなければ、残った全録の更新はない（recording_pending=0）', () => {
    expect(run().status).toBe(0);
    expect(readFileSync(join(state, 'last-result'), 'utf8')).toContain('recording_pending=0\n');
  });

  describe('更新の前の状態の記録（previous-release）', () => {
    beforeEach(() => {
      mkdirSync(join(deploy, '.install-state'), { recursive: true });
      writeFileSync(join(deploy, '.install-state', 'version'), '0.11.0\n');
      put('project-containers', 'proj-1\nproj-2\n');
      put('project-images', 'sha256:old\n');
      put('project-images-after', 'sha256:new\n');
      put('project-services', 'web sha256:oldweb\nworker sha256:oldworker\n');
      put('mirakc-tag-id', 'sha256:tagged\n');
      put(
        'backup-out',
        'バックアップを取った：mirune-20261231-120000（1.0 MB）\n世代の整理：1本を残し、0本を削除した（日ごと7、週ごと4）\n',
      );
      put('migrations-count', '64\n');
    });

    const prev = () => readFileSync(join(state, 'previous-release'), 'utf8');

    it('バージョン、イメージのタグとID、サービスごとのイメージ、バックアップの名前、マイグレーションの数を記録する', () => {
      const r = run();
      expect(r.status).toBe(0);
      expect(r.out).toContain('バックアップを取った：mirune-20261231-120000');
      const text = prev();
      expect(text).toContain('version=0.11.0\n');
      expect(text).toContain('image=mirune-mirakc:dev sha256:tagged\n');
      expect(text).toContain('container=web sha256:oldweb\n');
      expect(text).toContain('container=worker sha256:oldworker\n');
      expect(text).toContain('backup=mirune-20261231-120000\n');
      expect(text).toContain('migrations_before=64\n');
      expect(text).toContain('migrations_after=64\n');
      expect(text).toMatch(/build_seconds=\d+\n/);
      expect(existsSync(join(state, 'previous-release.new'))).toBe(false);
      // previous-images（古いイメージの整理が読む）も残す
      expect(readFileSync(join(state, 'previous-images'), 'utf8')).toBe('sha256:old\n');
    });

    it('バージョンもイメージも変わらない更新では、1つ前の記録を動かさない', () => {
      writeFileSync(join(state, 'previous-release'), 'version=0.10.0\n');
      put('project-images-after', 'sha256:old\n');
      expect(run().status).toBe(0);
      expect(prev()).toBe('version=0.10.0\n');
      expect(existsSync(join(state, 'previous-release.new'))).toBe(false);
    });

    it('同じバージョンの更新（全録のみの再作成など）では、イメージが変わっても1つ前の記録を動かさない', () => {
      writeFileSync(join(state, 'previous-release'), 'version=0.10.0\n');
      // gitの木でない木の表示用のバージョンは <版>-dev
      writeFileSync(join(root, 'package.json'), '{\n  "version": "0.11.0"\n}\n');
      writeFileSync(join(deploy, '.install-state', 'version'), '0.11.0-dev\n');
      expect(run().status).toBe(0);
      expect(prev()).toBe('version=0.10.0\n');
    });

    it('self-update.shの子のときは、self-update.shが書いたソースの位置に続けて書く', () => {
      writeFileSync(join(state, 'previous-release.new'), 'version=0.11.0\nsource=git:abc\n');
      expect(run([], '', { MIRUNE_UPDATE_PARENT: 'self-update' }).status).toBe(0);
      expect(prev()).toMatch(/^version=0\.11\.0\nsource=git:abc\nimage=/);
    });

    it('失敗したときは、記録を previous-release.new のまま残す（復元に使う）', () => {
      put('fail-up', '');
      expect(run().status).not.toBe(0);
      expect(readFileSync(join(state, 'previous-release.new'), 'utf8')).toContain(
        'backup=mirune-20261231-120000\n',
      );
      expect(existsSync(join(state, 'previous-release'))).toBe(false);
    });
  });

  it('rootで実行したときは、終わりに .update-state の所有者を deploy/ の所有者に戻す', () => {
    const bin = join(root, 'bin');
    writeFileSync(
      join(bin, 'id'),
      '#!/bin/sh\nif [ "${1-}" = -u ]; then echo 0; else /usr/bin/id "$@"; fi\n',
    );
    writeFileSync(join(bin, 'chown'), '#!/bin/sh\necho "chown $*" >> "$FAKE/chown.log"\n');
    chmodSync(join(bin, 'id'), 0o755);
    chmodSync(join(bin, 'chown'), 0o755);
    // deploy/ の所有者は、試験を動かす利用者によらず、1000:1000（root自身のときは戻さない）とする
    const ls = (uid: number) =>
      `#!/bin/sh\nif [ "\${1-}" = -nd ] && [ "\${2-}" = "${deploy}" ]; then echo "drwxr-xr-x 2 ${uid} ${uid} 64 Jan 1 00:00 $2"; else exec /bin/ls "$@"; fi\n`;
    writeFileSync(join(bin, 'ls'), ls(1000));
    chmodSync(join(bin, 'ls'), 0o755);
    expect(run().status).toBe(0);
    expect(readFileSync(join(fake, 'chown.log'), 'utf8')).toBe(`chown -R 1000:1000 ${state}\n`);
    rmSync(join(fake, 'chown.log'));
    writeFileSync(join(bin, 'ls'), ls(0));
    expect(run().status).toBe(0);
    expect(existsSync(join(fake, 'chown.log'))).toBe(false);
  });

  it('rootで実行したときは、今のリリースのソースとそこまでのディレクトリの所有者も戻す（rootの持ち物で残ったものを直す）', () => {
    const bin = join(root, 'bin');
    writeFileSync(
      join(bin, 'id'),
      '#!/bin/sh\nif [ "${1-}" = -u ]; then echo 0; else /usr/bin/id "$@"; fi\n',
    );
    writeFileSync(join(bin, 'chown'), '#!/bin/sh\necho "chown $*" >> "$FAKE/chown.log"\n');
    writeFileSync(
      join(bin, 'ls'),
      `#!/bin/sh\nif [ "\${1-}" = -nd ] && [ "\${2-}" = "${deploy}" ]; then echo "drwxr-xr-x 2 1000 1000 64 Jan 1 00:00 $2"; else exec /bin/ls "$@"; fi\n`,
    );
    for (const f of ['id', 'chown', 'ls']) chmodSync(join(bin, f), 0o755);
    mkdirSync(join(deploy, '.install-state'), { recursive: true });
    writeFileSync(
      join(deploy, '.install-state', 'release-files'),
      'apps/web/new-dir/route.ts\nnotes/a.txt\n../outside\n',
    );
    expect(run().status).toBe(0);
    expect(readFileSync(join(fake, 'chown.log'), 'utf8')).toBe(
      `chown -R 1000:1000 ${state}\n` +
        'chown -h 1000:1000 apps apps/web apps/web/new-dir apps/web/new-dir/route.ts notes notes/a.txt\n',
    );
  });

  describe('--plan（見込み）', () => {
    const mirakcHash = () =>
      spawnSync(
        'sh',
        ['-c', `. "${join(here, 'lib.sh')}"; mirakc_build_hash "${join(deploy, 'mirakc')}"`],
        {
          encoding: 'utf8',
        },
      ).stdout.trim();
    const listState = () => (existsSync(state) ? readdirSync(state).sort() : []);

    beforeEach(() => {
      put('b-build-hash', `${mirakcHash()}\n`);
      put('migrations-count', '2\n');
      mkdirSync(join(root, 'packages/shared/src/db/migrations/meta'), { recursive: true });
      writeFileSync(
        join(root, 'packages/shared/src/db/migrations/meta/_journal.json'),
        JSON.stringify(
          { entries: [{ tag: '0000_a' }, { tag: '0001_b' }, { tag: '0002_c' }] },
          null,
          2,
        ),
      );
      put(
        'update-info',
        '{"convert":{"active":1,"queued":0,"etaSec":600},"playback":{"active":0},"reserveRecording":false}\n',
      );
    });

    function plan(args: string[] = [], extra: Record<string, string> = {}) {
      const r = spawnSync('sh', [updateSh, '--plan', ...args], {
        encoding: 'utf8',
        input: 'yes\n',
        env: envFor(extra),
      });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    }

    it('何もbuild・再作成せず、状態も書かずに、見込みのJSONのみを標準出力に出す', () => {
      const before = listState();
      put('calls.log', '');
      const r = plan(['--include-recording']);
      expect(r.status, r.stderr).toBe(0);
      const json = JSON.parse(r.stdout) as Record<string, unknown>;
      expect(json).toMatchObject({
        recording: { state: 'none', changes: [], unknown: [], stations: 2 },
        migrations: { applied: 2, total: 3, pending: 1 },
        info: { convert: { active: 1, queued: 0, etaSec: 600 } },
        build: { services: ['web', 'worker', 'mirakc-a'] },
        workerReplaced: true,
      });
      expect(called(/ build/)).toBe(false);
      expect(called(/ up /)).toBe(false);
      expect(calls().filter((l) => l.includes(' run '))).toEqual([
        'docker compose run --rm --no-deps -T admin admin update info --json',
      ]);
      expect(called(/ (stop|rm|tag|restart) /)).toBe(false);
      expect(listState()).toEqual(before);
      expect(readFileSync(join(fake, 'cid'), 'utf8')).toBe('cid-original\n');
      expect(r.stderr).toContain('全録（mirakc-a）の再作成は不要です。');
    });

    describe('空き容量', () => {
      beforeEach(() => {
        put('docker-root', `${root}\n`);
        put('system-df', 'Images|16.1GB|4GB (25%)\nBuild Cache|12.88GB|12.88GB\n');
      });

      it('20 GB以上あれば、足りるとして返す', () => {
        put('df-seq', '30000000\n');
        const r = plan();
        expect(r.status, r.stderr).toBe(0);
        expect(JSON.parse(r.stdout)).toMatchObject({
          disk: { availableKb: 30000000, requiredKb: 20971520, enough: true, cleanup: false },
        });
      });

      it('足りなくても、ビルドキャッシュを消せば足りるなら、整理してから作る見込みとして開始できる', () => {
        put('df-seq', '18000000\n');
        const r = plan();
        expect(r.status, r.stderr).toBe(0);
        expect(JSON.parse(r.stdout)).toMatchObject({
          disk: { enough: true, cleanup: true, reclaimableKb: 12578125, buildCacheKb: 12578125 },
        });
        expect(r.stderr).toContain('使用していないビルドキャッシュ（約12.0 GB）を整理します');
        // 見込みでは何も消さない
        expect(called(/prune/)).toBe(false);
      });

      it('消しても足りなければ開始できず、内訳を返す', () => {
        put('df-seq', '5000000\n');
        const r = plan();
        expect(r.status, r.stderr).toBe(0);
        expect(JSON.parse(r.stdout)).toMatchObject({
          disk: { enough: false, cleanup: false, imagesKb: 15722656, buildCacheKb: 12578125 },
        });
        expect(r.stderr).toContain('内訳は、イメージが約15.0 GB、ビルドキャッシュが約12.0 GBで');
      });
    });

    it('全録のイメージの入力・定義・deploy/mirakc/ の変更を、再作成が必要として返す（再作成はしない）', () => {
      put('b-build-hash', 'old\n');
      put('current-hash', 'hash2\n');
      writeFileSync(join(deploy, 'mirakc', 'entrypoint.sh'), 'echo changed\n');
      const r = plan(['--include-recording']);
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout)).toMatchObject({
        recording: { state: 'needed', changes: ['image', 'definition', 'files'] },
      });
      expect(recreatedA()).toBe(false);
    });

    it('新しい木（UPDATE_PLAN_TREE）の deploy/mirakc/ と、渡された指紋で比べる', () => {
      const tree = join(root, 'newtree');
      mkdirSync(join(tree, 'deploy/mirakc'), { recursive: true });
      writeFileSync(join(tree, 'deploy/compose.yml'), 'name: mirune\n');
      writeFileSync(join(tree, 'deploy/mirakc/Dockerfile'), 'FROM mirakc:new\n');
      const r = plan([], { UPDATE_PLAN_TREE: tree, UPDATE_PLAN_MIRAKC_HASH: 'fromrelease' });
      expect(r.status, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout)).toMatchObject({
        recording: { state: 'needed', changes: ['image', 'files'] },
      });
      // composeの定義は、新しい木のファイルを、この環境のプロジェクトのディレクトリで読む
      expect(called(new RegExp(`--project-directory ${deploy}`))).toBe(true);
    });

    it('古いバージョンの管理コマンド（update infoがない）なら、infoはnull', () => {
      rmSync(join(fake, 'update-info'));
      const r = plan();
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout)).toMatchObject({ info: null });
    });

    it('--checkと同時には指定できない', () => {
      const r = plan(['--check']);
      expect(r.status).toBe(1);
    });
  });
});

describe('元のバージョンへの復元（--rollback）', () => {
  const recordFile = () => join(state, 'previous-release');
  const writeRecord = (file: string, extra: string[] = []) => {
    mkdirSync(state, { recursive: true });
    writeFileSync(
      file,
      [
        'version=0.11.0',
        'source=git:abc1234',
        'image=mirune-web:dev sha256:aaa',
        'image=mirune-worker:cpu sha256:bbb',
        'image=mirune-mirakc:dev sha256:ccc',
        'backup=mirune-20261231-120000',
        'migrations_before=64',
        'migrations_after=65',
        ...extra,
        '',
      ].join('\n'),
    );
  };
  beforeEach(() => {
    put('services', 'postgres\nredis\ndb-migrate\nweb\nworker\nmirakc-b\nadmin\n');
    writeRecord(recordFile());
    put('calls.log', '');
  });

  /** 全録（mirakc-a）に触れた呼び出し（再作成、停止、設定の生成、イメージのタグ） */
  const touchedRecording = () =>
    calls().filter(
      (l) => /\bmirakc-a\b/.test(l) && /compose .*\b(up|stop|restart|rm|kill|create)\b/.test(l),
    ).length > 0 ||
    called(/mirakc generate.*--target a/) ||
    called(/^docker tag .*mirune-mirakc/) ||
    called(/mirakc migrate --step (prepare|commit)/);

  it('記録のイメージにタグを付け直して本体を再作成する。全録のイメージ・コンテナ・設定には触れない', () => {
    const r = run(['--rollback', '--record', recordFile()]);
    expect(r.out).toContain('全録（mirakc-a）のイメージは切り替えません');
    expect(called(/^docker tag sha256:aaa mirune-web:dev$/)).toBe(true);
    expect(called(/^docker tag sha256:bbb mirune-worker:cpu$/)).toBe(true);
    expect(touchedRecording()).toBe(false);
    expect(recreatedA()).toBe(false);
    // buildもマイグレーションもバックアップもしない
    expect(called(/^docker compose build/)).toBe(false);
    expect(called(/admin admin backup now/)).toBe(false);
    expect(called(/run --rm --no-deps db-migrate/)).toBe(false);
    expect(called(/^docker compose .*\bup\b.* web\b/)).toBe(true);
    expect(r.out).toContain('全録（mirakc-a）には触れていません。');
    // 全録のコンテナIDは変わらない
    expect(readFileSync(join(fake, 'cid'), 'utf8')).toBe('cid-original\n');
    // マイグレーションを適用していた記録で、データベースを戻さなかったことを警告する（終了コード2）
    expect(r.status).toBe(2);
    expect(r.out).toContain('データベースは復元していません（--restore-databaseの指定なし）');
    expect(called(/backup restore/)).toBe(false);
    // 復元は1回のみ（記録に印を付ける）。画面の「元のバージョンに復元する」は消す（null）
    expect(readFileSync(recordFile(), 'utf8')).toMatch(/\nrolled_back_at=\d+\n$/);
    expect(called(/postgres psql .*-v v=null$/)).toBe(true);
  });

  it('全録の中身が変わって見えても、端末でyesと答えても、復元では全録を再作成しない', () => {
    put('built-layers', 'layersB\n');
    put('current-hash', 'hash2\n');
    const r = run(['--rollback', '--record', recordFile(), '--restore-database'], 'yes\nyes\n');
    expect(r.status).toBe(0);
    expect(recreatedA()).toBe(false);
    expect(touchedRecording()).toBe(false);
    expect(readFileSync(join(fake, 'cid'), 'utf8')).toBe('cid-original\n');
  });

  it('マイグレーションを適用していない記録なら、データベースに触れずに終了コード0', () => {
    writeFileSync(
      recordFile(),
      readFileSync(recordFile(), 'utf8').replace('migrations_after=65', 'migrations_after=64'),
    );
    const r = run(['--rollback', '--record', recordFile()]);
    expect(r.status).toBe(0);
    expect(r.out).toContain('元のバージョン（');
    expect(called(/backup restore/)).toBe(false);
  });

  it('--restore-databaseなら、web・workerを停止し、元のイメージの管理コマンドでバックアップから戻してから本体を起こす', () => {
    const r = run(['--rollback', '--record', recordFile(), '--restore-database']);
    expect(r.status).toBe(0);
    const log = calls();
    const stop = log.findIndex((l) => /^docker compose stop web worker$/.test(l));
    const restore = log.findIndex((l) =>
      l.endsWith('admin admin backup restore mirune-20261231-120000 --yes --force'),
    );
    const migrate = log.findIndex((l) => l.includes('run --rm --no-deps db-migrate'));
    const flush = log.findIndex((l) => l.includes('redis sh -c') && l.includes('mirune:bull:*'));
    const up = log.findIndex((l) => /^docker compose .*\bup\b.* web\b/.test(l));
    const tag = log.findIndex((l) => l.startsWith('docker tag sha256:bbb'));
    expect(tag).toBeGreaterThanOrEqual(0);
    expect(stop).toBeGreaterThan(tag);
    expect(restore).toBeGreaterThan(stop);
    expect(migrate).toBeGreaterThan(restore);
    expect(flush).toBeGreaterThan(migrate);
    expect(up).toBeGreaterThan(flush);
    // 全録は停止しない
    expect(touchedRecording()).toBe(false);
    expect(log.some((l) => /compose stop .*mirakc/.test(l))).toBe(false);
    expect(r.out).toContain(
      'データベースを、更新の直前（mirune-20261231-120000）の状態に復元しました。',
    );
    // redisは全体を消さない（ワーカーの設定などを残す）。消すのはキューと、データベースの行の番号を指すキーのみ
    expect(called(/FLUSHALL|FLUSHDB/)).toBe(false);
    const del = log[flush] ?? '';
    for (const pattern of [
      'mirune:convert:cancel:*',
      'mirune:cm-logo:lgd:*',
      'mirune:cm-source:*',
    ]) {
      expect(del).toContain(pattern);
    }
    expect(del).not.toContain('mirune:worker:');
  });

  it('記録のイメージが残っていなければ、タグを1つも付け替えず、何も再作成せずに中止する', () => {
    put('missing-images', 'sha256:bbb\n');
    const r = run(['--rollback', '--record', recordFile(), '--restore-database']);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('元のバージョンのイメージ（mirune-worker:cpu）が残っていないため');
    expect(called(/^docker tag /)).toBe(false);
    expect(called(/\bup\b/)).toBe(false);
    expect(called(/backup restore/)).toBe(false);
    expect(readFileSync(recordFile(), 'utf8')).not.toContain('rolled_back_at=');
  });

  it('失敗した更新の記録（.new）で戻したら、1つ前の記録として残す', () => {
    const next = join(state, 'previous-release.new');
    writeRecord(next);
    rmSync(recordFile());
    expect(run(['--rollback', '--record', next, '--restore-database']).status).toBe(0);
    expect(existsSync(next)).toBe(false);
    expect(readFileSync(recordFile(), 'utf8')).toContain('rolled_back_at=');
  });

  it('全録の再作成や記録の指定の誤りとは組み合わせられない', () => {
    expect(run(['--rollback', '--record', recordFile(), '--include-recording']).status).toBe(1);
    expect(run(['--rollback']).status).toBe(1);
    expect(run(['--record', recordFile()]).status).toBe(1);
    expect(run(['--restore-database']).status).toBe(1);
    expect(called(/^docker tag /)).toBe(false);
  });

  it('復元の記録を画面に知らせる：成功した更新の終わりに、復元できる記録を書く', () => {
    rmSync(recordFile());
    mkdirSync(join(deploy, '.install-state'), { recursive: true });
    writeFileSync(join(deploy, '.install-state', 'version'), '0.11.0\n');
    put('project-containers', 'proj-1\n');
    put('project-images', 'sha256:old\n');
    put('project-images-after', 'sha256:new\n');
    put('project-services', 'web sha256:oldweb\n');
    put('mirakc-tag-id', 'sha256:tagged\n');
    put('backup-out', 'バックアップを取った：mirune-20261231-120000（1.0 MB）\n');
    put('migrations-count', '64\n');
    writeFileSync(join(state, 'previous-release.new'), 'version=0.11.0\nsource=git:abc1234\n');
    expect(run([], '', { MIRUNE_UPDATE_PARENT: 'self-update' }).status).toBe(0);
    const line = calls().find((l) => /postgres psql .*-v v=\{/.test(l)) ?? '';
    expect(line).toContain('"available":true');
    expect(line).toContain('"version":"0.11.0"');
    expect(line).toContain('"databaseRestore":false');
    expect(line).toContain('"failedUpdate":false');
  });
});
