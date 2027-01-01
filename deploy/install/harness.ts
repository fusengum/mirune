import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * インストーラーの試験の道具。本物のデバイスやdockerは使わず、PATHを作り物の置き場だけにして、
 * インストーラーを流す。作り物は、呼ばれた引数をcalls.logに残し、fake/ の下のファイルの内容を返す。
 * PATHにないコマンドは「入っていない」ことになる（nvidia-smi、tailscale、lsusb、git、jq）。
 */

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = join(here, '..', '..');

// 本物をそのまま使う道具（ほかは作り物か、なし）
const REAL_TOOLS = [
  'awk', 'sed', 'grep', 'cat', 'printf', 'tr', 'head', 'tail', 'sort', 'cut', 'mkdir', 'mv', 'rm', 'cp', 'cmp',
  'diff', 'chmod', 'date', 'wc', 'ls', 'basename', 'dirname', 'tee', 'mktemp', 'touch', 'find', 'uniq', 'sleep',
  'paste', 'readlink', 'env', 'expr', 'sha256sum', 'shasum', 'ln', 'od', 'xargs', 'rmdir', 'tar',
]; // prettier-ignore

/** 試験に使うsh。INSTALL_TEST_DASH=1でLinuxのsh（dash）と同じ解釈で確かめられる */
export function testShell(): string {
  return process.env.INSTALL_TEST_DASH === '1' ? '/bin/dash' : '/bin/sh';
}

/**
 * binに、本物をそのまま使う道具だけのリンクを置く。PATHをこの置き場だけにすると、手元やCIの入れ物に
 * たまたま入っている道具（lsblkなど）を拾わない
 */
export function linkRealTools(bin: string): void {
  for (const [tool, path] of realToolPaths()) symlinkSync(path, join(bin, tool));
}

let toolPaths: [string, string][] | undefined;
/** 本物をそのまま使う道具の場所（最初の1回だけ調べる） */
function realToolPaths(): [string, string][] {
  toolPaths ??= REAL_TOOLS.flatMap((tool): [string, string][] => {
    const r = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' });
    const path = r.stdout.trim();
    return r.status === 0 && path.startsWith('/') ? [[tool, path]] : [];
  });
  return toolPaths;
}

const FAKE_DOCKER = `#!/bin/sh
F="$FAKE"
echo "docker $*" >> "$F/calls.log"
# docker-brokenがあると、dockerはどのコマンドも失敗する（デーモンの起動し直しの最中、権限がないとき）
if [ -f "$F/docker-broken" ]; then echo 'Cannot connect to the Docker daemon' >&2; exit 1; fi
cmd=$1; shift
case "$cmd" in
  info)
    # docker-deniedがあると、dockerグループの権限のないプロセス（sgの外）からは操作できない
    if [ -f "$F/docker-denied" ] && [ -z "\${FAKE_IN_SG-}" ]; then echo 'permission denied' >&2; exit 1; fi
    case "$*" in
      *LiveRestoreEnabled*) cat "$F/live-restore" ;;
      *DockerRootDir*) cat "$F/docker-root" ;;
      *Runtimes*) cat "$F/runtimes" ;;
    esac ;;
  version) cat "$F/docker-version" ;;
  ps)
    case "$*" in
      *"project=mirune-tuner"*) [ -f "$F/tuner-container" ] && cat "$F/tuner-container" || true ;;
      *"service=worker"*) [ -f "$F/worker-container" ] && cat "$F/worker-container" || true ;;
      *"project=mirune"*"{{.Names}}"*) [ -f "$F/mirune-names" ] && cat "$F/mirune-names" || true ;;
      *" -q"*)
        case "$*" in
          *"project=mirune"*) [ -f "$F/mirune-containers" ] && cat "$F/mirune-containers" || true ;;
          *)
            if [ -f "$F/all-containers" ]; then cat "$F/all-containers"
            elif [ -f "$F/mirune-containers" ]; then cat "$F/mirune-containers"; fi ;;
        esac ;;
      # コンテナごとの「イメージ|composeのプロジェクト」（others-images：Mirune以外のコンテナが使うイメージの行）
      *"{{.Image}}"*) [ -f "$F/others-images" ] && cat "$F/others-images" || true ;;
      *"{{.Names}}"*) [ -f "$F/all-ports" ] && cat "$F/all-ports" || true ;;
      *) [ -f "$F/own-ports" ] && cat "$F/own-ports" || true ;;
    esac ;;
  image)
    case "$1" in
      ls) [ -f "$F/images" ] && cat "$F/images" || true ;;
      inspect)
        case "$*" in *ubuntu:24.04*) [ -f "$F/smoke-image" ] || exit 1 ;; esac
        cat "$F/layers" ;;
      rm) [ -f "$F/fail-image-rm" ] && exit 1 || true ;;
      *) cat "$F/layers" ;;
    esac ;;
  inspect)
    # 見張り（watch.sh）の確かめ：最後の引数がコンテナの名前。起動した時刻、起動のエラー、つないでいる置き場所
    for last; do :; done
    case "$*" in
      *State.StartedAt*) if [ -f "$F/started-$last" ]; then cat "$F/started-$last"; else echo '2099-01-01T00:00:00.000000000Z'; fi; exit 0 ;;
      *State.Error*) [ -f "$F/error-$last" ] && cat "$F/error-$last" || true; exit 0 ;;
      *.Mounts*) [ -f "$F/mounts-$last" ] && cat "$F/mounts-$last" || true; exit 0 ;;
    esac
    case "$*" in
      *config-hash*) cat "$F/hash-current" ;;
      *config_files*) [ -f "$F/config-files" ] && cat "$F/config-files" || true ;;
      *Config.Image*) [ -f "$F/worker-image" ] && cat "$F/worker-image" || true ;;
      *.Image*) echo 'sha256:running' ;;
    esac ;;
  run)
    [ -f "$F/fail-gpu-smoke" ] && exit 1 || true ;;
  # 録画用のディスクの見張り（deploy/storage/watch.sh）が、データベースの設定（Webhook）をpsqlで読む
  exec)
    case "$*" in
      # coordinatorの通知があるか（coord-notifiedの数。なければ0）
      *"from notifications"*) if [ -f "$F/coord-notified" ]; then cat "$F/coord-notified"; else echo 0; fi ;;
      *psql*) [ -f "$F/webhook" ] && cat "$F/webhook" || true ;;
      # コンテナの中から目印が見えるか（nomarker-<名前>があれば見えない）
      *"test -f"*) [ -f "$F/nomarker-$1" ] && exit 1 || true ;;
    esac ;;
  compose)
    echo "COMPOSE_FILE=\${COMPOSE_FILE-} PROFILES=\${COMPOSE_PROFILES-}" >> "$F/env.log"
    ENVF=''
    while :; do
      case "\${1-}" in
        --env-file) ENVF=$2; shift 2 ;;
        --project-directory | --profile | -f) shift 2 ;;
        *) break ;;
      esac
    done
    sub=$1; shift
    case "$sub" in
      version) cat "$F/compose-version" ;;
      config)
        case "$*" in
          *--images*) [ -f "$F/compose-images" ] && cat "$F/compose-images" || true ;;
          *--hash*)
            # いまの重ね（.envを指す）と新しい重ね（一時ファイルのenv）で、別の値を返せる
            case "$ENVF" in
              */.env) echo "mirakc-a $(cat "$F/hash-current")" ;;
              *) echo "mirakc-a $(cat "$F/hash-new")" ;;
            esac ;;
          *) printf 'services:\\n  mirakc-a:\\n    image: mirune-mirakc:dev\\n' ;;
        esac ;;
      ps)
        case "$*" in
          *" -aq"* | *"-aq "*) [ -f "$F/cid" ] && cat "$F/cid" || true ;;
          *) cat "$F/ps.out" ;;
        esac ;;
      build) [ -f "$F/fail-build" ] && exit 1 || true ;;
      run)
        [ -f "$F/fail-run" ] && exit 1
        # mirakcのイメージのscan.sh（チューナーの一覧と局の検出。docs/design/isdb-scanner.md §3）は、本物のscan.shを
        # 作り物のisdb-scanner（fake/isdb-scanner）で流す。結果は状態ディレクトリ（FAKE_STATE_DIR）に残る
        case "$*" in
          # チューナーPCの設定の生成。本物のconfig.shを流し、動作中のentrypointと同じく next/ を current/ にする
          *" /config.sh")
            lnb=0
            case "$*" in *TUNER_PC_LNB=1*) lnb=1 ;; esac
            dec=0
            case "$*" in *TUNER_PC_DECODE=1*) dec=1 ;; esac
            PATH="$FAKE_REAL_PATH" STATE_DIR="$FAKE_STATE_DIR" TUNER_PC_LNB=$lnb TUNER_PC_DECODE=$dec sh "$FAKE_CONFIG_SH" || exit 1
            if [ -f "$FAKE_STATE_DIR/next/config.yml" ]; then
              echo reload >> "$F/calls.log"
              PATH="$FAKE_REAL_PATH" rm -rf "$FAKE_STATE_DIR/current" "$FAKE_STATE_DIR/reload"
              PATH="$FAKE_REAL_PATH" mv "$FAKE_STATE_DIR/next" "$FAKE_STATE_DIR/current"
            fi ;;
          *"/usr/local/lib/mirune/scan.sh"*)
            for _m; do :; done
            echo "scan.sh $_m" >> "$F/calls.log"
            [ -f "$F/fail-scan-run" ] && exit 1
            PATH="$FAKE_REAL_PATH" STATE_DIR="$FAKE_STATE_DIR" ISDB_SCANNER="$F/isdb-scanner" \
              ISDB_SCAN_TIMEOUT="$(cat "$F/isdb-scan-timeout" 2>/dev/null || echo 900)" \
              sh "$FAKE_SCAN_SH" "$_m" ;;
        esac ;;
      up)
        [ -f "$F/fail-up" ] && exit 1
        # 本物の --waitは、ヘルスチェックに通らないコンテナがあると失敗する。予約・視聴（mirakc-b）と全録（mirakc-a）は、
        # 初期設定の前は設定を待つだけで通らないので、--waitの対象に含めるとインストールが止まる
        case " $* " in
          *" --wait "*)
            case " $* " in
              *" mirakc-a "* | *" mirakc-b "*) echo 'container is unhealthy' >&2; exit 1 ;;
            esac ;;
        esac
        case " $* " in *" mirakc-a "*) echo cid-new > "$F/cid" ;; esac ;;
      exec)
        case "$*" in
          *nvidia-smi*) [ -f "$F/fail-gpu-exec" ] && exit 1 || true ;;
          *"test -d /dev/bus/usb"*) [ -f "$F/fail-usb-exec" ] && exit 1 || true ;;
          *'/api/version'*) [ -f "$F/mirakc-down" ] && exit 22 || true ;;
        esac ;;
    esac ;;
esac
exit 0
`;

/** 作り物のISDBScanner（docs/design/isdb-scanner.md §2。実機のPT3・DVB版の出力の形） */
const ISDB_SCANNER_FAKE = `#!/bin/sh
if [ "$1" = --list-tuners ]; then cat "$FAKE/isdb-tuners.txt"; exit 0; fi
echo "Scanning ISDB-T channels..."
case "$(cat "$FAKE/isdb-scan-mode" 2>/dev/null || echo ok)" in
  ok) cp "$FAKE/isdb-channels.json" "$1/Channels.json" ;;
  empty) echo '{"Terrestrial":[],"BS":[],"CS":[]}' > "$1/Channels.json" ;;
  slow) sleep 30 ;;
esac
exit 0
`;
export const ISDB_TUNERS_PT3 = [
  '==== ISDBScanner version 1.3.3 ====',
  'Available ISDB-T tuners:',
  '  [V4L-DVB] Earthsoft PT3 (Terrestrial) #1 (/dev/dvb/adapter1/frontend0) ',
  '  [V4L-DVB] Earthsoft PT3 (Terrestrial) #2 (/dev/dvb/adapter3/frontend0) ',
  '========',
  'Available ISDB-S tuners:',
  '  [V4L-DVB] Earthsoft PT3 (Satellite) #1 (/dev/dvb/adapter0/frontend0) ',
  '  [V4L-DVB] Earthsoft PT3 (Satellite) #2 (/dev/dvb/adapter2/frontend0) ',
  '========',
  'Available ISDB-T/ISDB-S multi tuners:',
  '========',
  '',
].join('\n');
export const ISDB_TUNERS_NONE = [
  '==== ISDBScanner version 1.3.3 ====',
  'Available ISDB-T tuners:',
  '========',
  'Available ISDB-S tuners:',
  '========',
  'Available ISDB-T/ISDB-S multi tuners:',
  '========',
  '',
].join('\n');
const ISDB_CHANNELS = JSON.stringify({
  Terrestrial: [
    {
      physical_channel: 'T27',
      network_id: 32736,
      transport_stream_id: 32736,
      services: [
        { service_id: 1024, service_type: 1, service_name: 'テスト総合１' },
        { service_id: 1025, service_type: 1, service_name: 'テスト総合２' },
      ],
    },
  ],
  BS: [
    {
      physical_channel: 'BS15/TS0',
      network_id: 4,
      transport_stream_id: 16432,
      services: [{ service_id: 101, service_type: 1, service_name: 'ＢＳテスト' }],
    },
  ],
  CS: [],
});

const FAKE_CURL = `#!/bin/sh
echo "curl $*" >> "$FAKE/calls.log"
# -K -（設定を標準入力から）と --data-binary @<ファイル> を残す（Webhookの送り方の確かめ）
case " $* " in *" -K - "*) cat > "$FAKE/curl-config" ;; esac
prev=''
for a; do
  if [ "$prev" = --data-binary ]; then case "$a" in @*) cp "\${a#@}" "$FAKE/curl-body" ;; esac; fi
  prev=$a
done
[ -f "$FAKE/fail-curl" ] && exit 22
case "$*" in
  # チューナーPCの動作確認
  *'/api/tuners'*) cat "$FAKE/api-tuners" 2>/dev/null; exit 0 ;;
  *'/api/services'*) echo '[{"serviceId":1024}]'; exit 0 ;;
  *'/stream?decode=0'*) cat "$FAKE/stream-size" 2>/dev/null || printf 1000; exit 0 ;;
  # 復号した放送（-o の先に、stream.tsの中身を書く。なければ空）
  *'/stream?decode=1'*)
    out=''; prev=''
    for a; do [ "$prev" = -o ] && out=$a; prev=$a; done
    if [ -f "$FAKE/stream.ts" ]; then cp "$FAKE/stream.ts" "$out"; else : > "$out"; fi
    exit 0 ;;
  # px4_drvの配布物（-o の先に、px4-drv.debの中身を書く。なければ取得の失敗）
  *px4-drv-dkms*)
    [ -f "$FAKE/px4-drv.deb" ] || exit 22
    out=''; prev=''
    for a; do [ "$prev" = -o ] && out=$a; prev=$a; done
    cp "$FAKE/px4-drv.deb" "$out"; exit 0 ;;
  *download.docker.com*) [ -f "$FAKE/fail-curl-docker" ] && exit 22; echo 'FAKE DOCKER KEY'; exit 0 ;;
  *libnvidia-container/gpgkey*) echo 'FAKE NVIDIA KEY'; exit 0 ;;
  *nvidia-container-toolkit.list*) echo 'deb https://nvidia.github.io/libnvidia-container/stable/deb/$(ARCH) /'; exit 0 ;;
  *'/api/health'*) [ -f "$FAKE/web-down" ] && exit 22 || exit 0 ;;
  *'/api/version'*) [ -f "$FAKE/mirakc-down" ] && exit 22 || exit 0 ;;
esac
exit 0
`;

// 最も長く一致するマウント先の行（mounts: 「マウント先 デバイス番号 空き(KB)」）を選ぶ
const MOUNT_AWK = `awk -v p="$p" '{ mp = $1; ok = (mp == "/" || p == mp || index(p, mp "/") == 1)
  if (ok && length(mp) >= best) { best = length(mp); bm = mp; bd = $2; ba = $3 } }
  END { MODE }' "$FAKE/mounts"`;

const FAKE_DF = `#!/bin/sh
for a; do p=$a; done
${MOUNT_AWK.replace('MODE', 'print "Filesystem 1024-blocks Used Available Capacity Mounted on"; printf "fake 0 0 %s 0%% %s\\n", ba, bm')}
`;

const FAKE_STAT = `#!/bin/sh
fmt=$2; p=$3
case "$fmt" in
  %d) ${MOUNT_AWK.replace('MODE', 'print bd')} ;;
  %u) cat "$FAKE/owner-uid" ;;
  # 持ち主・グループ・権限。stat-<名前>があればそれを、なければowner-uidとgid 1000、755
  '%u %g %a') if [ -f "$FAKE/stat-$(basename "$p")" ]; then cat "$FAKE/stat-$(basename "$p")"; else echo "$(cat "$FAKE/owner-uid") 1000 755"; fi ;;
  %t) cat "$FAKE/major-$(basename "$p")" ;;
  %t:%T) echo "$(cat "$FAKE/major-$(basename "$p")"):0" ;;
esac
`;

// グループ：user-groups（グループの一覧。usermodで足される）、proc-groups（いまのプロセスの権限。sgの中ではuser-groups）
const FAKE_ID = `#!/bin/sh
user=''
case "$1" in -u | -g | -un | -gn | -nG) user=\${2-} ;; esac
if [ -n "$user" ] && [ "$user" != tester ]; then exit 1; fi
groups_of() { if [ -f "$FAKE/$1" ]; then cat "$FAKE/$1"; else echo tester; fi; }
case "$1" in
  -nG) groups_of user-groups ;;
  -Gn) if [ -n "\${FAKE_IN_SG-}" ]; then groups_of user-groups; else groups_of proc-groups; fi ;;
  -u) if [ -n "$user" ]; then echo 1000; else cat "$FAKE/uid"; fi ;;
  -g) echo 1000 ;;
  -un) echo tester ;;
  -gn) echo tester ;;
esac
`;

// findmnt -n -o FSTYPE -T <パス>：fstypes（「マウント先 種類」）の最も長く一致する行の種類。なければ失敗
const FAKE_FINDMNT = `#!/bin/sh
# findmnt --verify --tab-file <ファイル>：/etc/fstab に足す行の確かめ。fail-fstab-verifyがあれば通らない
if [ "\${1-}" = --verify ]; then
  echo "findmnt $*" >> "$FAKE/calls.log"
  [ -f "$FAKE/fail-fstab-verify" ] && exit 1
  exit 0
fi
for a; do p=$a; done
[ -f "$FAKE/fstypes" ] || exit 1
awk -v p="$p" '{ mp = $1; ok = (mp == "/" || p == mp || index(p, mp "/") == 1)
  if (ok && length(mp) >= best) { best = length(mp); t = $2 } }
  END { if (t == "") exit 1; print t }' "$FAKE/fstypes"
`;

// whiptail：答えはwhiptail-pick（質問の文で選ぶ）か、whiptail-answersの先頭の行（「終了コード 答え」）。答えは本物と同じく標準エラーに出す。
// 答えが尽きたら、Enter（既定のまま決定）と同じく、--default-itemか入力欄の既定値を返す（--defaultnoは「いいえ」）
const FAKE_WHIPTAIL = `#!/bin/sh
printf 'whiptail' >> "$FAKE/calls.log"
for a; do printf ' %s' "$a" | tr '\\n' '/' >> "$FAKE/calls.log"; done
echo >> "$FAKE/calls.log"
# 文を見せるだけの画面は、答えを使わない
case " $* " in *" --msgbox "*) exit 0 ;; esac
line=''
# whiptail-pick：1行に「質問の文の一部|終了コード 答え」。引数に文の一部を含む画面には、その答えを返す
if [ -f "$FAKE/whiptail-pick" ]; then
  while IFS= read -r p; do
    case "$*" in *"\${p%%|*}"*) line=\${p#*|}; break ;; esac
  done < "$FAKE/whiptail-pick"
fi
if [ -z "$line" ] && [ -s "$FAKE/whiptail-answers" ]; then
  line=$(head -n 1 "$FAKE/whiptail-answers")
  tail -n +2 "$FAKE/whiptail-answers" > "$FAKE/whiptail-answers.tmp"
  mv "$FAKE/whiptail-answers.tmp" "$FAKE/whiptail-answers"
fi
if [ -n "$line" ]; then
  rc=\${line%% *}
  case "$line" in *' '*) printf '%s' "\${line#* }" >&2 ;; esac
  exit "$rc"
fi
prev=''; kind=''; def=''
for a; do
  case "$prev" in --default-item) def=$a ;; esac
  case "$a" in --inputbox) kind=input ;; --defaultno) exit 1 ;; esac
  prev=$a
done
if [ "$kind" = input ]; then for a; do def=$a; done; fi
[ -z "$def" ] || printf '%s' "$def" >&2
exit 0
`;

const FAKE_SUDO = `#!/bin/sh
echo "sudo $*" >> "$FAKE/calls.log"
exec "$@"
`;

// install -d（ディレクトリ）と、install -D -m 権限 元 先（ファイル。親も作る）
const FAKE_INSTALL = `#!/bin/sh
echo "install $*" >> "$FAKE/calls.log"
dir=0
while [ $# -gt 0 ]; do
  case "$1" in
    -d) dir=1; shift ;;
    -D) shift ;;
    -o | -g | -m) shift 2 ;;
    *) break ;;
  esac
done
if [ "$dir" -eq 1 ]; then
  for d; do mkdir -p "$d"; done
else
  mkdir -p "$(dirname "$2")"
  cp "$1" "$2"
fi
`;

// apt-get：呼ばれた引数を残す。installで入れたものは、pkgsに足し、コマンドの作り物を置く
// （docker-ceならdocker、docker-compose-pluginならComposeの新しいバージョン、nvidia-container-toolkitならnvidia-ctk）
const FAKE_APT_GET = `#!/bin/sh
echo "apt-get $*" >> "$FAKE/calls.log"
[ -f "$FAKE/fail-apt" ] && exit 100
bin=$(dirname "$0")
if [ "$1" = install ]; then
  for p; do
    case "$p" in -*) continue ;; esac
    echo "$p" >> "$FAKE/pkgs"
    case "$p" in
      docker-ce) cp "$FAKE/docker.fake" "$bin/docker"; chmod 755 "$bin/docker" ;;
      docker-compose-plugin) echo 2.40.0 > "$FAKE/compose-version" ;;
      nvidia-container-toolkit) cp "$FAKE/nvidia-ctk.fake" "$bin/nvidia-ctk"; chmod 755 "$bin/nvidia-ctk" ;;
      usbip | linux-tools-generic) cp "$FAKE/usbip.fake" "$bin/usbip"; chmod 755 "$bin/usbip" ;;
    esac
  done
fi
exit 0
`;

// usbip：apt-getでusbip（Debian）かlinux-tools-generic（Ubuntu）を入れると置く作り物。list -r は usbip-list.out を返す
// （なければ失敗）。portは usbip-port.out を返す。versionは成功する。つなぐ・外すは、呼ばれた引数を残すだけ
const FAKE_USBIP = `#!/bin/sh
echo "usbip $*" >> "$FAKE/calls.log"
case "$1" in
  list) [ -f "$FAKE/usbip-list.out" ] && cat "$FAKE/usbip-list.out" || exit 1 ;;
  port) [ ! -f "$FAKE/usbip-port.out" ] || cat "$FAKE/usbip-port.out" ;;
esac
exit 0
`;

const FAKE_NVIDIA_CTK = `#!/bin/sh
echo "nvidia-ctk $*" >> "$FAKE/calls.log"
case "$*" in "runtime configure"*) echo '{"runc":{},"nvidia":{}}' > "$FAKE/runtimes" ;; esac
exit 0
`;

// up：ログインのアドレス（login-url）を標準エラーに出す。login-completeがあれば2秒後に接続した状態（tailscale-running.json）に替わって終わる。
// なければ、ログインされないまま待ち続ける（インストーラーが上限で止める）。up-failがあれば、すぐに失敗する
const FAKE_TAILSCALE = `#!/bin/sh
echo "tailscale $*" >> "$FAKE/calls.log"
case "$1" in
  status) cat "$FAKE/tailscale.json" ;;
  up)
    [ -f "$FAKE/up-fail" ] && { echo 'failed to connect to local tailscaled' >&2; exit 1; }
    if [ -f "$FAKE/login-url" ]; then
      printf '\nTo authenticate, visit:\n\n\t%s\n' "$(cat "$FAKE/login-url")" >&2
    fi
    if [ -f "$FAKE/login-complete" ]; then
      sleep 2
      cp "$FAKE/tailscale-running.json" "$FAKE/tailscale.json"
      exit 0
    fi
    sleep 30 ;;
  serve)
    case "$2" in
      status) [ -f "$FAKE/serve-status" ] && cat "$FAKE/serve-status" || true ;;
      *)
        [ -f "$FAKE/fail-serve" ] && exit 1
        for a; do t=$a; done
        echo "https://machine.example.ts.net (tailnet only) proxy $t" > "$FAKE/serve-status" ;;
    esac ;;
esac
`;

/** tailscale status --json の作り物。stateはBackendState、certDomainsが空ならHTTPS証明書が無効（CertDomains: null） */
export function tailscaleStatus(
  state: string,
  certDomains: string[] = ['machine.example.ts.net'],
): string {
  const self =
    state === 'Running'
      ? '  "Self": {\n    "DNSName": "machine.example.ts.net.",\n    "HostName": "machine"\n  },\n'
      : '  "Self": null,\n';
  const certs =
    certDomains.length === 0
      ? 'null'
      : `[\n${certDomains.map((d) => `    "${d}"`).join(',\n')}\n  ]`;
  return `{\n  "Version": "1.80.0",\n  "BackendState": "${state}",\n${self}  "CertDomains": ${certs},\n  "Peer": {}\n}\n`;
}

// 録画用のディスクの用意（docs/design/installer.md §16）。どれも呼ばれた引数をcalls.logに残す
// mount <マウント先>：mountsとprocの /proc/self/mounts に足す（fail-mountがあれば失敗）
const FAKE_MOUNT = `#!/bin/sh
echo "mount $*" >> "$FAKE/calls.log"
[ -f "$FAKE/fail-mount" ] && exit 32
for a; do t=$a; done
printf '%s 3 1000000000\\n' "$t" >> "$FAKE/mounts"
mkdir -p "$INSTALL_PROC_ROOT/proc/self"
printf '/dev/fake %s ext4 rw 0 0\\n' "$t" >> "$INSTALL_PROC_ROOT/proc/self/mounts"
exit 0
`;

// sfdisk <ディスク>：標準入力をsfdisk.inに残し、1つ目のパーティションのデバイスを置く
const FAKE_SFDISK = `#!/bin/sh
echo "sfdisk $*" >> "$FAKE/calls.log"
cat > "$FAKE/sfdisk.in"
[ -f "$FAKE/fail-sfdisk" ] && exit 1
for a; do d=$a; done
n=$(basename "$d")
case "$n" in *[0-9]) p=\${n}p1 ;; *) p=\${n}1 ;; esac
: > "$INSTALL_DEV_ROOT/dev/$p"
exit 0
`;

const FAKE_SYSTEMCTL = `#!/bin/sh
echo "systemctl $*" >> "$FAKE/calls.log"
if [ "$1" != is-active ]; then
  [ -f "$FAKE/fail-systemctl-$1" ] && exit 1
  exit 0
fi
if grep -qx "$2" "$FAKE/active-units" 2>/dev/null; then echo active; exit 0; fi
echo inactive; exit 3
`;

const SIMPLE: Record<string, string> = {
  curl: FAKE_CURL,
  docker: FAKE_DOCKER,
  df: FAKE_DF,
  stat: FAKE_STAT,
  id: FAKE_ID,
  sudo: FAKE_SUDO,
  install: FAKE_INSTALL,
  lsblk: '#!/bin/sh\ncat "$FAKE/lsblk.out"\n',
  ss: '#!/bin/sh\ncat "$FAKE/ss.out"\n',
  systemctl: FAKE_SYSTEMCTL,
  // チューナーPCの接続元の制限。呼ばれた引数を残すだけ
  nft: '#!/bin/sh\necho "nft $*" >> "$FAKE/calls.log"\n[ -f "$FAKE/fail-nft" ] && exit 1\nexit 0\n',
  // 入っているパッケージ（pkgsに1行1つ）。apt-getは呼ばれた引数を残すだけ
  'dpkg-query':
    '#!/bin/sh\nfor a; do p=$a; done\nif grep -qx "$p" "$FAKE/pkgs" 2>/dev/null; then printf "install ok installed"; else exit 1; fi\n',
  'apt-get': FAKE_APT_GET,
  // 鍵の変換（--dearmor）は、そのまま通す
  gpg: '#!/bin/sh\necho "gpg $*" >> "$FAKE/calls.log"\ncat\n',
  // dockerグループに入れる（user-groupsに足す）
  mount: FAKE_MOUNT,
  umount:
    '#!/bin/sh\necho "umount $*" >> "$FAKE/calls.log"\n[ -f "$FAKE/fail-umount" ] && exit 32\nexit 0\n',
  sfdisk: FAKE_SFDISK,
  // wipefs：wipefs-<デバイス名>があれば、見つかった署名としてその中身を出す
  wipefs:
    '#!/bin/sh\necho "wipefs $*" >> "$FAKE/calls.log"\nfor a; do d=$a; done\ncat "$FAKE/wipefs-$(basename "$d")" 2>/dev/null\nexit 0\n',
  partprobe: '#!/bin/sh\necho "partprobe $*" >> "$FAKE/calls.log"\n',
  udevadm: '#!/bin/sh\necho "udevadm $*" >> "$FAKE/calls.log"\n',
  'mkfs.ext4':
    '#!/bin/sh\necho "mkfs.ext4 $*" >> "$FAKE/calls.log"\n[ -f "$FAKE/fail-mkfs" ] && exit 1\nexit 0\n',
  // blkid -p -s UUID -o value <デバイス>：blkid-<デバイス名>（なければ作り物のUUID）
  blkid:
    '#!/bin/sh\necho "blkid $*" >> "$FAKE/calls.log"\nfor a; do d=$a; done\nif [ -f "$FAKE/blkid-$(basename "$d")" ]; then cat "$FAKE/blkid-$(basename "$d")"; else echo 0f0e0d0c-0000-4000-8000-000000000001; fi\n',
  // systemd-escape --path --suffix=mount /a/b → a-b.mount（本物の「-」の書き換えは省く）
  'systemd-escape':
    '#!/bin/sh\nfor a; do p=$a; done\nprintf "%s.mount\\n" "$(printf "%s" "${p#/}" | tr / -)"\n',
  chown: '#!/bin/sh\necho "chown $*" >> "$FAKE/calls.log"\n',
  // modprobe：fail-modprobeがあれば失敗。modprobe-<名前>があれば、書かれたデバイス（1行に「名前 メジャー番号」）を /dev に作る
  modprobe: `#!/bin/sh
echo "modprobe $*" >> "$FAKE/calls.log"
[ -f "$FAKE/fail-modprobe" ] && exit 1
for a; do mod=$a; done
if [ -f "$FAKE/modprobe-$mod" ]; then
  while read -r n major; do : > "$INSTALL_DEV_ROOT/dev/$n"; echo "$major" > "$FAKE/major-$(basename "$n")"; done < "$FAKE/modprobe-$mod"
fi
exit 0
`,
  // modinfo -n <名前>：modinfo-<名前>があれば、このカーネルにモジュールがある
  modinfo:
    '#!/bin/sh\nfor a; do m=$a; done\n[ -f "$FAKE/modinfo-$m" ] && echo "/lib/modules/$m.ko"\n',
  usermod:
    '#!/bin/sh\necho "usermod $*" >> "$FAKE/calls.log"\necho "tester docker" > "$FAKE/user-groups"\n',
  // sg docker -c コマンド：dockerグループの権限で実行し直す
  sg: '#!/bin/sh\necho "sg $1" >> "$FAKE/calls.log"\nFAKE_IN_SG=1 exec /bin/sh -c "$3"\n',
  timedatectl: '#!/bin/sh\necho "NTPSynchronized=$(cat "$FAKE/ntp")"\n',
  uname:
    '#!/bin/sh\ncase "$1" in -s) cat "$FAKE/uname-s" ;; -m) echo x86_64 ;; -r) if [ -f "$FAKE/uname-r" ]; then cat "$FAKE/uname-r"; else echo 6.8.0-45-generic; fi ;; -n) echo testhost ;; esac\n',
  findmnt: FAKE_FINDMNT,
  // LANのアドレス（lan_address）：ip-route.outがあればip route getの出力として返す
  ip: '#!/bin/sh\ncase "$*" in *"link show"*) f=ip-link.out ;; *"addr show"*) f=ip-addr.out ;; *) f=ip-route.out ;; esac\n[ -f "$FAKE/$f" ] && cat "$FAKE/$f" || exit 1\n',
  hostname: '#!/bin/sh\n[ -f "$FAKE/hostname-I.out" ] && cat "$FAKE/hostname-I.out" || exit 1\n',
  getent: '#!/bin/sh\necho "render:x:109:"\n',
  nproc: '#!/bin/sh\necho 4\n',
};

export interface Options {
  /** 入れる作り物（既定はすべてtrueの相当。falseで「そのコマンドがない」） */
  docker?: boolean;
  /** 作り物ではなく、手元の本物のdockerを使う（--checkと --dry-runの確認用） */
  realDocker?: boolean;
  lsblk?: boolean;
  ss?: boolean;
  nvidia?: boolean;
  /** nvidiaのとき、GPUのデバイス（/dev/nvidia*）をdev/dev/ の下に置く（既定は置く。falseで置かない） */
  nvidiaNodes?: boolean;
  tailscale?: boolean;
  /** qrencode（ログインのアドレスのQRコード）を入れる */
  qrencode?: boolean;
  lsusb?: boolean;
  git?: boolean;
  /** 画面のウィザードのwhiptail。答えはwhiptail-answers（1行に「終了コード 答え」、呼ばれるたびに先頭から）。
   * 呼ばれた引数はcalls.logに「whiptail …」で残る */
  whiptail?: boolean;
}

export interface Machine {
  root: string;
  fake: string;
  bin: string;
  repo: string;
  deploy: string;
  hdd: string;
  data: string;
  put(name: string, text: string): void;
  rm(name: string): void;
  calls(): string[];
  called(re: RegExp): boolean;
  /** /dev の前置き（INSTALL_DEV_ROOT）。デバイスはdev/dev/ の下に置く */
  dev: string;
  /** /sys の前置き（INSTALL_SYS_ROOT）。USBのインターフェースはsys/sys/bus/usb/devices/ の下に置く */
  sys: string;
  /** /etc と /usr/share/keyrings の前置き（INSTALL_FS_ROOT） */
  fsroot: string;
  /** /proc の前置き（INSTALL_PROC_ROOT）。WSL2の印やpid 1のmountinfoはproc/proc/ の下に置く */
  proc: string;
  run(args?: string[], input?: string, env?: Record<string, string>): Result;
  /** チューナーPCのモード（install/tuner-pc.sh）を流す。状態の置き場はdataの下 */
  tunerPc(args?: string[], input?: string, env?: Record<string, string>): Result;
  /** アンインストーラー（install/uninstall.sh）を流す */
  uninstall(args?: string[], input?: string, env?: Record<string, string>): Result;
  cleanup(): void;
}

export interface Result {
  status: number | null;
  out: string;
  stdout: string;
  stderr: string;
}

const ROOT_DEV = 1;
const HDD_DEV = 2;

export function makeMachine(opts: Options = {}): Machine {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mirune-install-')));
  const fake = join(root, 'fake');
  const bin = join(root, 'bin');
  const repo = join(root, 'repo');
  const deploy = join(repo, 'deploy');
  const hdd = join(root, 'hdd');
  const data = join(root, 'data');
  const dev = join(root, 'devroot');
  for (const d of [
    fake,
    bin,
    join(deploy, 'install'),
    join(deploy, 'update'),
    join(deploy, 'web'),
    join(deploy, 'mirakc'),
    hdd,
    join(dev, 'dev'),
  ]) {
    mkdirSync(d, { recursive: true });
  }

  // 実物の配置をそのまま写す
  mkdirSync(join(deploy, 'storage'), { recursive: true });
  mkdirSync(join(deploy, 'tuner-pc'), { recursive: true });
  mkdirSync(join(deploy, 'lib'), { recursive: true });
  for (const f of [
    'install/install.sh',
    'install/uninstall.sh',
    'install/lib.sh',
    'install/tuner-pc.sh',
    'lib/disks.sh',
    'tuner-pc/compose.yml',
    'tuner-pc/host-sync.sh',
    'tuner-pc/config.sh',
    'update/lib.sh',
    'storage/watch.sh',
  ]) {
    copyFileSync(join(repoRoot, 'deploy', f), join(deploy, f));
  }
  for (const f of [
    'compose.yml',
    'compose.nvidia.yml',
    'compose.intel.yml',
    'compose.amd.yml',
    '.env.example',
  ]) {
    copyFileSync(join(repoRoot, 'deploy', f), join(deploy, f));
  }
  writeFileSync(join(repo, 'pnpm-lock.yaml'), '');
  writeFileSync(join(repo, 'package.json'), '{\n  "version": "9.8.7"\n}\n');
  writeFileSync(join(deploy, 'web', 'Dockerfile'), 'FROM node\n');
  writeFileSync(join(deploy, 'mirakc', 'Dockerfile'), 'FROM mirakc\n');
  writeFileSync(join(deploy, 'mirakc', 'entrypoint.sh'), 'echo entry\n');

  // PATHの道具
  linkRealTools(bin);
  const skip = new Set<string>();
  if (opts.docker === false || opts.realDocker) skip.add('docker');
  if (opts.lsblk === false) skip.add('lsblk');
  if (opts.ss === false) skip.add('ss');
  for (const [name, text] of Object.entries(SIMPLE)) {
    if (skip.has(name)) continue;
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }
  if (opts.realDocker) {
    const real = spawnSync('sh', ['-c', 'command -v docker'], { encoding: 'utf8' }).stdout.trim();
    if (real.startsWith('/')) symlinkSync(real, join(bin, 'docker'));
  }
  const optional: Record<string, string> = {};
  if (opts.nvidia) optional['nvidia-smi'] = '#!/bin/sh\ncat "$FAKE/nvidia-smi.out"\n';
  if (opts.nvidia && opts.nvidiaNodes !== false) {
    // 実機（VM）の /dev/nvidia* と同じ名前
    for (const node of [
      'nvidia0',
      'nvidiactl',
      'nvidia-uvm',
      'nvidia-uvm-tools',
      'nvidia-modeset',
    ]) {
      writeFileSync(join(dev, 'dev', node), '');
    }
  }
  if (opts.tailscale) optional.tailscale = FAKE_TAILSCALE;
  if (opts.qrencode) {
    optional.qrencode =
      '#!/bin/sh\necho "qrencode $*" >> "$FAKE/calls.log"\nfor a; do u=$a; done\necho "QRCODE[$u]"\n';
  }
  // lsusb -vのときはlsusb-v.out（なければlsusb.outと同じ）を返す
  if (opts.lsusb) {
    optional.lsusb =
      '#!/bin/sh\nif [ "${1-}" = -v ] && [ -f "$FAKE/lsusb-v.out" ]; then cat "$FAKE/lsusb-v.out"; else cat "$FAKE/lsusb.out"; fi\n';
  }
  if (opts.git) optional.git = '#!/bin/sh\necho "test-abc1234"\n';
  if (opts.whiptail) optional.whiptail = FAKE_WHIPTAIL;
  for (const [name, text] of Object.entries(optional)) {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }

  const put = (name: string, text: string) => {
    writeFileSync(join(fake, name), text);
  };

  // 標準の機械：Linux、DockerとComposeは新しい、ルートはSSD、もう1つHDD
  put('calls.log', '');
  // apt-getでdocker-ce、nvidia-container-toolkitを入れたときに置く作り物
  put('docker.fake', FAKE_DOCKER);
  put('usbip.fake', FAKE_USBIP);
  put('nvidia-ctk.fake', FAKE_NVIDIA_CTK);
  put('docker-version', '29.1.0\n');
  put('compose-version', '2.40.0\n');
  put('live-restore', 'true\n');
  put('docker-root', `${root}/docker\n`);
  put('runtimes', '{"runc":{},"nvidia":{}}\n');
  put('layers', 'layersA\n');
  put('hash-current', 'hashA\n');
  put('hash-new', 'hashA\n');
  put('cid', 'cid-old\n');
  put('mounts', `/ ${ROOT_DEV} 41943040\n${hdd} ${HDD_DEV} 2900000000\n`);
  put('owner-uid', '1000\n');
  put('uid', '1000\n');
  put('uname-s', 'Linux\n');
  put('ntp', 'yes\n');
  put('active-units', '');
  put(
    'lsblk.out',
    [
      'NAME="vda" PKNAME="" TYPE="disk" ROTA="0" SIZE="68719476736" MOUNTPOINT="" MODEL=""',
      'NAME="vda1" PKNAME="vda" TYPE="part" ROTA="0" SIZE="68719476736" MOUNTPOINT="/" MODEL=""',
      'NAME="sdb" PKNAME="" TYPE="disk" ROTA="1" SIZE="3000592982016" MOUNTPOINT="" MODEL="WDC WD30EZRX"',
      `NAME="sdb1" PKNAME="sdb" TYPE="part" ROTA="1" SIZE="3000592982016" MOUNTPOINT="${hdd}" MODEL=""`,
      '',
    ].join('\n'),
  );
  put('ss.out', '');
  // 作り物のISDBScanner（scan.shが呼ぶ）。--list-tuners は isdb-tuners.txt、スキャンは isdb-scan-mode（ok：isdb-channels.json を置く、
  // empty：局のないChannels.json、fail：置かない、slow：終わらない）に従う
  put('isdb-scanner', ISDB_SCANNER_FAKE);
  chmodSync(join(fake, 'isdb-scanner'), 0o755);
  put('isdb-tuners.txt', ISDB_TUNERS_PT3);
  put('isdb-channels.json', ISDB_CHANNELS);
  put('nvidia-smi.out', 'NVIDIA GeForce GTX 1080, 535.183.01\n');
  put('lsusb.out', 'Bus 001 Device 003: ID 04e6:5810 Identive Technologies SCR3310\n');
  put('tailscale.json', tailscaleStatus('Running'));
  put('tailscale-running.json', tailscaleStatus('Running'));
  put('ip-route.out', '192.0.2.1 via 192.0.2.254 dev eth0 src 192.0.2.10 uid 1000\n    cache\n');
  put(
    'ps.out',
    [
      'postgres running healthy',
      'redis running healthy',
      'web running healthy',
      'worker running ',
      // 初期設定の前は、予約・視聴も全録も設定を待つだけで、ヘルスチェックに通らない
      'mirakc-b running unhealthy',
      'mirakc-a running unhealthy',
      '',
    ].join('\n'),
  );
  mkdirSync(join(root, 'docker'), { recursive: true });
  // dockerグループがある（見張りのサービスに足す。なければ警告する試験は、このファイルを消す）
  if (opts.docker !== false) {
    mkdirSync(join(root, 'fsroot', 'etc'), { recursive: true });
    writeFileSync(join(root, 'fsroot', 'etc', 'group'), 'root:x:0:\ndocker:x:999:\n');
  }
  // 標準の機械には3000の応答がある（web-downを置くと応答しなくなる）

  const env = (extra: Record<string, string>): Record<string, string> => ({
    PATH: bin,
    INSTALL_WIDTH: '400',
    FAKE: fake,
    INSTALL_DEV_ROOT: dev,
    // /sys は、既定では何も置かない（本物のUSBは見ない）。置くときはputせずsys/ の下に作る
    INSTALL_SYS_ROOT: join(root, 'sysroot'),
    INSTALL_PROC_ROOT: join(root, 'procroot'),
    // Windows（WSL2）の試験で、Windows側のtailscale.exeの代わり（置いたときだけ見つかる）
    INSTALL_TAILSCALE_EXE: join(root, 'win', 'tailscale.exe'),
    INSTALL_MEMINFO: join(fake, 'meminfo'),
    INSTALL_OS_RELEASE: join(fake, 'os-release'),
    // /etc と /usr/share/keyrings の前置き（DockerとToolkitの配布元の登録、daemon.json）
    INSTALL_FS_ROOT: join(root, 'fsroot'),
    // 録画用のディスクをマウントする場所の親
    INSTALL_DISK_BASE: join(root, 'srv', 'mirune'),
    INSTALL_HEALTH_WAIT: '0',
    // 作り物のdocker compose runが流す、本物のscan.shの置き場と状態ディレクトリ、本物のPATH（jqとtimeoutを使う）
    FAKE_STATE_DIR: join(data, 'mirakc-a'),
    FAKE_SCAN_SH: join(repoRoot, 'deploy', 'mirakc', 'scan.sh'),
    FAKE_REAL_PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: opts.realDocker ? (process.env.HOME ?? root) : root,
    ...extra,
  });
  put('meminfo', 'MemTotal:       8000000 kB\n');
  put(
    'os-release',
    'ID=ubuntu\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\nUBUNTU_CODENAME=noble\n',
  );

  return {
    root,
    fake,
    bin,
    repo,
    deploy,
    hdd,
    data,
    dev,
    sys: join(root, 'sysroot'),
    fsroot: join(root, 'fsroot'),
    proc: join(root, 'procroot'),
    put,
    rm: (name) => {
      rmSync(join(fake, name), { force: true });
    },
    calls: () => readFileSync(join(fake, 'calls.log'), 'utf8').split('\n'),
    called: (re) =>
      readFileSync(join(fake, 'calls.log'), 'utf8')
        .split('\n')
        .some((l) => re.test(l)),
    run: (args = [], input = '', extra = {}) => {
      // 音声の文字起こしは、NVIDIAのGPUのある機械では既定で入る（質問も1つ増える）。ほかの試験の流れを変えないよう、
      // 指定がなければASR=noを足す。既定と質問を試すときは、envにMIRUNE_TEST_ASR_ASKを渡す
      const withAsr =
        args.some((a) => a.startsWith('ASR=')) || extra.MIRUNE_TEST_ASR_ASK
          ? args
          : [...args, '--set', 'ASR=no'];
      // 局の検出（チューナーがあれば質問が1つ増え、6分の検出を流す）も同じ。指定がなければSCAN_CHANNELS=noを足す。
      // 質問と既定を試すときは、envにMIRUNE_TEST_SCAN_ASKを渡す
      const withScan =
        withAsr.some((a) => a.startsWith('SCAN_CHANNELS=')) || extra.MIRUNE_TEST_SCAN_ASK
          ? withAsr
          : [...withAsr, '--set', 'SCAN_CHANNELS=no'];
      const r = spawnSync(testShell(), [join(deploy, 'install', 'install.sh'), ...withScan], {
        encoding: 'utf8',
        input,
        env: env(extra),
        cwd: root,
      });
      return { status: r.status, out: r.stdout + r.stderr, stdout: r.stdout, stderr: r.stderr };
    },
    tunerPc: (args = [], input = '', extra = {}) => {
      const r = spawnSync(testShell(), [join(deploy, 'install', 'tuner-pc.sh'), ...args], {
        encoding: 'utf8',
        input,
        env: env({
          MIRUNE_TUNER_DATA_DIR: data,
          FAKE_STATE_DIR: join(data, 'mirakc'),
          FAKE_CONFIG_SH: join(deploy, 'tuner-pc', 'config.sh'),
          ...extra,
        }),
        cwd: root,
      });
      return { status: r.status, out: r.stdout + r.stderr, stdout: r.stdout, stderr: r.stderr };
    },
    uninstall: (args = [], input = '', extra = {}) => {
      const r = spawnSync(testShell(), [join(deploy, 'install', 'uninstall.sh'), ...args], {
        encoding: 'utf8',
        input,
        env: env(extra),
        cwd: root,
      });
      return { status: r.status, out: r.stdout + r.stderr, stdout: r.stdout, stderr: r.stderr };
    },
    cleanup: () => {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** PT3（DVB）とカードリーダー、NVIDIAのGPU、Tailscaleがそろった標準の録画サーバー */
export function addStandardHardware(m: Machine): void {
  mkdirSync(join(m.dev, 'dev', 'dvb', 'adapter0'), { recursive: true });
  mkdirSync(join(m.dev, 'dev', 'dvb', 'adapter1'), { recursive: true });
  mkdirSync(join(m.dev, 'dev', 'bus', 'usb'), { recursive: true });
}

export const listTree = (dir: string): string[] => {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      out.push(p);
      if (e.isDirectory()) walk(p);
    }
  };
  if (existsSync(dir)) walk(dir);
  return out.sort();
};

/** 標準の答え（置き場所は機械の一時ディレクトリの下）。--yesと一緒に使う */
export function standardSets(m: Machine, extra: Record<string, string> = {}): string[] {
  const sets: Record<string, string> = {
    DATA_DIR: m.data,
    RING_ROOT: `${m.hdd}/mirune/ring`,
    ARCHIVE_ROOT: `${m.hdd}/mirune/archive`,
    BACKUP_ROOT: `${m.hdd}/mirune/backup`,
    ...extra,
  };
  return Object.entries(sets).flatMap(([k, v]) => ['--set', `${k}=${v}`]);
}

/** PT3（DVB）、カードリーダー、NVIDIAのGPU、Tailscaleがそろった標準の録画サーバー */
export function standard(opts: Options = {}): Machine {
  const m = makeMachine({ nvidia: true, tailscale: true, lsusb: true, git: true, ...opts });
  addStandardHardware(m);
  return m;
}

export const envOf = (m: Machine): string => readFileSync(join(m.deploy, '.env'), 'utf8');

export const envValue = (m: Machine, key: string): string | undefined =>
  new RegExp(`^${key}=(.*)$`, 'm').exec(envOf(m))?.[1];

/** 注釈と空行を除いた中身 */
export const body = (text: string): string =>
  text
    .split('\n')
    .filter((l) => l.trim() !== '' && !l.trimStart().startsWith('#'))
    .join('\n');

export { HDD_DEV, ROOT_DEV };

/**
 * Windows（WSL2）のdistro。ルートはext4.vhdx（lsblkでは /mnt/wslg/distro と出る）、WSLgの置き場があり、
 * 録画用のディスク（Windows側からwsl --mount --bareで渡し、distroの /etc/fstab でマウントしたもの）がhdd。
 * TailscaleはWindows側（tailscale.exe）にあり、distroの中にはない。pid 1（systemd）の側からもhddが見える
 */
export function makeWslMachine(opts: Options = {}): Machine {
  const m = makeMachine({ nvidia: true, lsusb: true, ...opts });
  m.put('uname-r', '6.18.33.2-microsoft-standard-WSL2\n');
  mkdirSync(join(m.proc, 'proc', 'sys', 'fs', 'binfmt_misc'), { recursive: true });
  writeFileSync(join(m.proc, 'proc', 'sys', 'fs', 'binfmt_misc', 'WSLInterop'), 'enabled\n');
  m.put(
    'lsblk.out',
    [
      'NAME="sdd" PKNAME="" TYPE="disk" ROTA="1" SIZE="1099511627776" MOUNTPOINT="/mnt/wslg/distro" MODEL="Virtual Disk"',
      'NAME="sde" PKNAME="" TYPE="disk" ROTA="1" SIZE="1099511627776" MOUNTPOINT="/mnt/wslg/doc" MODEL="Virtual Disk"',
      'NAME="sdg" PKNAME="" TYPE="disk" ROTA="1" SIZE="4000787030016" MOUNTPOINT="" MODEL="ST4000DM004-2CV1"',
      `NAME="sdg1" PKNAME="sdg" TYPE="part" ROTA="1" SIZE="4000785104896" MOUNTPOINT="${m.hdd}" MODEL=""`,
      '',
    ].join('\n'),
  );
  m.put('fstypes', `/ ext4\n${m.hdd} ext4\n/mnt/c 9p\n`);
  setSystemMounts(m, ['/', m.hdd]);
  mkdirSync(join(m.root, 'win'), { recursive: true });
  writeFileSync(join(m.root, 'win', 'tailscale.exe'), FAKE_TAILSCALE);
  chmodSync(join(m.root, 'win', 'tailscale.exe'), 0o755);
  return m;
}

/** pid 1（systemd、Dockerを動かす側）から見えるマウント先を置く（/proc/1/mountinfo） */
export function setSystemMounts(m: Machine, mountPoints: string[]): void {
  mkdirSync(join(m.proc, 'proc', '1'), { recursive: true });
  writeFileSync(
    join(m.proc, 'proc', '1', 'mountinfo'),
    mountPoints
      .map((mp, i) => `${20 + i} 1 8:${i} / ${mp} rw,relatime - ext4 /dev/sd${i} rw\n`)
      .join(''),
  );
}
