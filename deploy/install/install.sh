#!/bin/sh
# Miruneのインストーラー。録画サーバー（Linux、またはWindows 11のWSL2）で、リポジトリを取得（git clone）したあとに実行する。
# Windowsでは、Windows側のインストーラー（deploy/windows/）が下ごしらえをしてから、distroの中でこれを動かす。
#   ./deploy/install/install.sh            # 質問に答えながらインストールする
#   ./deploy/install/install.sh --check    # 前提の確認だけを行う
#   ./deploy/install/install.sh --tuner-pc # このマシンをチューナーPCにする（tuner-pc.sh）
# 端末で実行すると、質問は矢印キーで選ぶ画面（whiptail）になる。--textで文字で聞く（docs/design/installer.md §21）。
# このマシンにつないだチューナーは、ドライバーがなくても見つけ、確かめてから入れる（docs/design/installer.md §20）。
# 前提の確認、置き場所の質問、.envとcompose.local.ymlの生成、ディレクトリの作成、ビルド、起動、動作確認、
# ブラウザで開くアドレスの案内（tailscale serveを使うなら、その設定）までを1本で行う。GPUのドライバとOSの設定は変えない。
# DockerとCompose、NVIDIA Container Toolkit、チューナーのドライバーが足りなければ、確かめてから公式の配布元から入れる（docs/design/installer.md §14、§20）。
# 起動したあとは、ブラウザで初期設定ウィザードに進む。更新は ./update/update.sh で行う。
# 設計は docs/design/installer.md、手順書は docs/runbook/install.md。

# A_<鍵> はlib.shのaskがevalで設定する
# shellcheck disable=SC2154
set -eu
umask 077

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
DEPLOY_DIR=$(cd "$SCRIPT_DIR/.." && pwd)

# チューナーPCのモードは、流れがほとんど重ならないので別のスクリプトにする（docs/design/tuner-pc-setup.md）
for _a in "$@"; do [ "$_a" != --tuner-pc ] || exec /bin/sh "$SCRIPT_DIR/tuner-pc.sh" "$@"; done

# --- 実行場所の確認（何かを呼ぶ前に） ----------------------------------------
# リポジトリを取得（git clone）した中の deploy/install/ から実行されていることだけを確かめる。取得の認証には触れない

if [ ! -f "$DEPLOY_DIR/compose.yml" ] || [ ! -f "$DEPLOY_DIR/../pnpm-lock.yaml" ] ||
  [ ! -f "$DEPLOY_DIR/web/Dockerfile" ] || [ ! -f "$DEPLOY_DIR/update/lib.sh" ] || [ ! -f "$SCRIPT_DIR/lib.sh" ] ||
  [ ! -f "$DEPLOY_DIR/lib/disks.sh" ]; then
  echo 'エラー：Miruneのリポジトリの中から実行されていません。' >&2
  echo 'リポジトリを取得して（git clone）、その中の deploy/install/install.sh を実行してください（手順書 docs/runbook/install.md の4）。' >&2
  exit 1
fi

# shellcheck source=../update/lib.sh
. "$DEPLOY_DIR/update/lib.sh"
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"
# shellcheck source=../lib/disks.sh
. "$DEPLOY_DIR/lib/disks.sh"

# Dockerを入れたあと、最初から実行し直すときに渡す（実行した場所と引数をそのまま）
ORIG_PWD=$(pwd)
ORIG_ARGS=''
for _a in "$@"; do ORIG_ARGS="$ORIG_ARGS $(sq "$_a")"; done

STATE_DIR=${INSTALL_STATE_DIR:-$DEPLOY_DIR/.install-state}
ENV_FILE=$DEPLOY_DIR/.env
LOCAL_FILE=$DEPLOY_DIR/compose.local.yml

CHECK_ONLY=0
DRY_RUN=0
YES=0
RECONFIGURE=0
REGENERATE=0
FOOTPRINT=0
SKIP_BUILD=0
TEXT_ONLY=0
ANSWERS_FILE=''

usage() {
  cat <<'USAGE'
使用方法：./deploy/install/install.sh [オプション]

  Miruneを録画サーバーにインストールします。前提の確認、置き場所の質問、設定ファイルの生成、
  ビルド、起動、動作確認までを行います。途中で停止したときは、同じコマンドをもう一度実行できます。

オプション：
  --check                前提の確認のみを行います（何も変更しません）
  --tuner-pc             このマシンを、Miruneがネットワーク越しに使用するチューナーPCにします（--tuner-pc --help）
  --dry-run              作成するファイルとディレクトリを表示して終了します（何も変更しません）
  --yes                  質問に回答せず、既定値で進めます（--setと --answersの指定は使用します）
  --answersファイル      質問の回答をKEY=VALUEの形で記述したファイル（秘密の値は記述しないでください）
  --set KEY=VALUE        質問の回答を1つ指定します（何回でも指定できます）
  --reconfigure          インストール済みの環境で、質問を再実行します（置き場所のデータは移行しません）
  --regenerate-compose   マシンのデバイスの設定（compose.local.yml）のみを再作成します（起動しません）
  --skip-build           ビルドをスキップします（イメージがすでにあるとき）
  --text                 質問を画面（ウィザード）ではなく、文字で1つずつ表示します
  --footprint            インストーラーが作成したもの（ファイル、ディレクトリ、コンテナ、イメージ）の一覧を表示します
  -h, --help             この説明を表示します

質問の鍵（--setとanswersに指定できるもの）：
  RUN_USER DATA_DIR DB_DIR RING_ROOT ARCHIVE_ROOT BACKUP_ROOT WORK_ROOT HLS_ROOT
  EXPORT_ROOT（録画のバックアップ用の置き場所。NASなどは、この下のフォルダーにマウントします。質問はしません。
    既定は、インストール済みなら現在の .envの値、なければ DATA_DIR/export。docs/runbook/export.md）
  ALLOW_BACKUP_SAME_DISK（バックアップの保存先を、データベースと同じディスクに配置することを許可する。試験的に導入する人のみ。
    ディスクが壊れるとバックアップも失われます。yes / no。既定は許さない）
  GPU（nvidia / intel / amd / none）WORKER_NAME
  LOCAL_TUNERS（このマシンのチューナーを使用する。yes / no。仮想マシンにUSBで接続したチューナーがある場合、新しいインストールの既定はno）
  SCAN_CHANNELS（新規に導入するとき、チューナーが見つかったら、受信できる局をこの場で検出する。yes / no。既定はyes。
    約6分かかり、アンテナ線をチューナーに接続してから行います。結果は、ブラウザの初期設定が最初の値として使用します（自動では登録しません）。
    導入したあとにもう一度実行したときは、チューナーの一覧を確認するのみで、局の検出はしません）
  ASR（音声の文字起こしを追加する。yes / no。新しいインストールの既定はNVIDIAのGPUがあればyes、なければno。
    インストール済みの環境の既定は、現在の状態。--reconfigureで、あとから追加・取り外しができます）
  ASR_REMOVE_MODELS（ASR=noで取り外すとき、取得済みのモデル（約1.6 GB）も削除する。yes / no。既定はno＝残す）
  CARD_READER（B-CASのカードリーダーの場所。yes＝このマシンに接続している / no＝使用しない。
    LAN越しのカードリーダー（remote）は廃止しました。カードリーダーは、チューナーPCかこのマシンに接続します）
  LAN_ACCESS（LANから開く。yes / no）HTTP_PORT（画面のポート。既定8730）TAILSCALE_SERVE GPU_SMOKE_TEST
  INSTALL_DOCKER（不足しているときにDockerとComposeを導入し、dockerグループに追加する。yes / no）
  INSTALL_NVIDIA_TOOLKIT（不足しているときにNVIDIA Container Toolkitを導入する。yes / no）
  INSTALL_TUNER_DRIVER（このマシンのチューナーにドライバーがないとき、導入する。yes / no。
    PT1・PT2・PT3はカーネルのドライバー、PX系などはpx4_drv（DKMSでこのマシンでビルド）を導入します）
  FIX_DIR_OWNER（すでにある置き場所に動作ユーザーが書き込めないとき、置き場所の所有者を変更する。yes / no）
  MOUNT_DISKS（録画に使用する、フォーマット済みのディスク。sdb1,sdc1 のようにデバイス名、または none）
  FORMAT_DISKS（ext4にフォーマットして録画に使用する、未使用のディスク。sdc のようにデバイス名。
    中身はすべて削除されます。--yesのみではフォーマットしません）
  RELEASE_SOURCE（新しいバージョンを、このMiruneの取得元で確認する。yes / no。取得元は、リリースの成果物か、
    gitのoriginのURLから推定し、GitHubかGitLabの場合のみ使用する。対話では確認してから設定します。--yesのみでは設定しません）
  STORAGE_WATCH（録画用のディスクが外れたときに知らせ、戻ったらMiruneを起動する監視（systemdのタイマー）を配置する。yes / no）
  CUSTOM_TUNER_COMMAND（画面から受信コマンドを手動で変更することを許可する。既定は許可しない。yes / no。
    許可すると、画面を開いた人が録画サーバーの中で動作するコマンドを変更できる。
    指定しなければ現在の設定のまま。no を指定すると削除する）

終了コード：0=完了、1=停止した（不足しているものがある）、2=完了したが確認が必要な点がある
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --check) CHECK_ONLY=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --yes | -y) YES=1; shift ;;
    --reconfigure) RECONFIGURE=1; shift ;;
    --regenerate-compose) REGENERATE=1; shift ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --text) TEXT_ONLY=1; shift ;;
    --footprint) FOOTPRINT=1; shift ;;
    --answers)
      [ "$#" -ge 2 ] || { echo 'エラー：--answersにはファイルが必要です。' >&2; exit 1; }
      ANSWERS_FILE=$2
      shift 2
      ;;
    --set)
      [ "$#" -ge 2 ] || { echo 'エラー：--setにはKEY=VALUEが必要です。' >&2; exit 1; }
      case "$2" in
        *=*) add_preset "${2%%=*}" "${2#*=}" ;;
        *) echo "エラー：--setにはKEY=VALUEの形で指定してください：$2" >&2; exit 1 ;;
      esac
      shift 2
      ;;
    -h | --help) usage; exit 0 ;;
    *) echo "エラー：知らないオプションです：$1" >&2; usage >&2; exit 1 ;;
  esac
done
[ -z "$ANSWERS_FILE" ] || load_answers_file "$ANSWERS_FILE"
# 画面のウィザードは、対話で聞くときだけ使う（--yes、--check、--footprintは聞かない）
if [ "$YES" -eq 1 ] || [ "$CHECK_ONLY" -eq 1 ] || [ "$FOOTPRINT" -eq 1 ]; then TEXT_ONLY=1; fi
tui_init "$TEXT_ONLY"

# 画面のポート（docs/design/plain-server.md §2）。--set HTTP_PORTと .envのMIRUNE_HTTP_PORTで変えられる。
# 指定がなければ8730。8730が使われていれば、空いているポート（8731〜8740）を提案する（前提の確認の中）。
# 前のバージョンの MIRUNE_WEB_PORT（127.0.0.1のポート）は読まない
WEB_PORT=$(kv_get "$PRESETS" HTTP_PORT)
WEB_PORT_FIXED=0
if [ -n "$WEB_PORT" ]; then
  WEB_PORT_FIXED=1
elif [ -f "$DEPLOY_DIR/.env" ]; then
  WEB_PORT=$(env_get "$DEPLOY_DIR/.env" MIRUNE_HTTP_PORT)
  [ -z "$WEB_PORT" ] || WEB_PORT_FIXED=1
fi
WEB_PORT=${WEB_PORT:-8730}
if ! valid_port "$WEB_PORT"; then
  echo "エラー：画面のポートの指定が正しくありません（$WEB_PORT）。1024〜65535の数字で指定してください。" >&2
  exit 1
fi
IS_WSL=0
# 画面が待ち受けるアドレス（前提の確認の時点の見込み）。LAN_ACCESS=noの指定か、.envのMIRUNE_HTTP_ADDRESS=127.0.0.1なら127.0.0.1
WEB_BIND=0.0.0.0
_lan=$(kv_get "$PRESETS" LAN_ACCESS)
if [ -n "$_lan" ]; then
  if [ "$(norm_yesno "$_lan" || true)" = no ]; then WEB_BIND=127.0.0.1; fi
elif [ -f "$DEPLOY_DIR/.env" ] && [ "$(env_get "$DEPLOY_DIR/.env" MIRUNE_HTTP_ADDRESS)" = 127.0.0.1 ]; then
  WEB_BIND=127.0.0.1
fi

# --- 進み具合の表示 ----------------------------------------------------------

CURRENT='（開始前）'
FINISHED=0
TMP_FILES=''
INSTALLED=0
HAVE_DOCKER=0

step() {
  CURRENT=$1
  say ''
  say "== $1"
}

# $1=変数名。一時ファイルを作って、その名前を変数に入れる（終了時に消す）
mk_tmp() {
  _t=$(mktemp)
  TMP_FILES="$TMP_FILES $_t"
  eval "$1=\$_t"
}

# sudo（root）で実行したとき、インストーラーが書いたもの（.env、compose.local.yml、状態のディレクトリ）を動作ユーザーのものにする。
# rootのままだと、動作ユーザーがdocker composeを使うと .envを読めない。.envの権限（600）は変えない
# shellcheck disable=SC2329 # trap（EXIT）のon_exitから呼ばれる
own_written_files() {
  [ "$(id -u)" -eq 0 ] && [ -n "${RUN_UID-}" ] && [ -n "${RUN_GID-}" ] && [ "$DRY_RUN" -eq 0 ] || return 0
  for _f in "$ENV_FILE" "$LOCAL_FILE" "$STATE_DIR" "${UPDATE_STATE_DIR:-$DEPLOY_DIR/.update-state}"; do
    [ -e "$_f" ] || continue
    chown -R "$RUN_UID:$RUN_GID" "$_f" 2>/dev/null ||
      printf '警告：%s の所有者を動作ユーザー（uid %s）にできませんでした。sudo chown -R %s:%s %s を実行してください。\n' \
        "$_f" "$RUN_UID" "$RUN_UID" "$RUN_GID" "$_f" >&2
  done
}

# shellcheck disable=SC2329 # trap（EXIT）から呼ばれる
on_exit() {
  rc=$?
  flush_log
  own_written_files
  # shellcheck disable=SC2086
  rm -f $TMP_FILES "$LOG_TMP"
  if [ "$rc" -ne 0 ] && [ "$FINISHED" -eq 0 ]; then
    printf '\nインストールを途中で中止しました（手順：%s）。\n' "$CURRENT" >&2
    echo '原因を修正してから、同じコマンドをもう一度実行してください（できている手順はスキップします）。' >&2
  fi
}
trap on_exit EXIT
trap 'exit 130' INT TERM HUP

LOG_TMP=$(mktemp)

# インストーラーを最初から実行し直す（Dockerを入れたあと、前提の確認をやり直すため）。$1=理由（group / setup）。
# 一般のユーザーで、いまのプロセスからDockerを操作できず、ユーザーはdockerグループに入っていれば、
# sg dockerで実行し直す（ログインし直さずに済む）。dockerグループなしで操作できるときは、そのまま実行し直す
reexec_installer() {
  # shellcheck disable=SC2086
  rm -f $TMP_FILES "$LOG_TMP"
  cd "$ORIG_PWD"
  FINISHED=1
  MIRUNE_INSTALL_REEXEC=$1
  export MIRUNE_INSTALL_REEXEC
  cmd="MIRUNE_INSTALL_REEXEC=$1 exec /bin/sh $(sq "$SCRIPT_DIR/install.sh")$ORIG_ARGS"
  if [ "$(id -u)" -ne 0 ] && ! process_in_docker_group && user_in_docker_group "$(id -un)" &&
    ! docker info >/dev/null 2>&1 </dev/null; then
    if ! command -v sg >/dev/null 2>&1; then
      say 'dockerグループの権限を付与するには、再度ログインする必要があります。再度ログインしてから、同じコマンドをもう一度実行してください。'
      exit 1
    fi
    exec sg docker -c "$cmd"
  fi
  eval "exec /bin/sh $(sq "$SCRIPT_DIR/install.sh")$ORIG_ARGS"
}

# 終わり方。確認してほしい点があれば終了コード2
finish() {
  FINISHED=1
  say ''
  if [ "$WARNINGS" -gt 0 ]; then
    say "完了しましたが、確認が必要な点が${WARNINGS}件あります（上の「警告」を確認してください）。"
    exit 2
  fi
  exit 0
}

cd "$DEPLOY_DIR"
APP_VERSION=$(app_version "$DEPLOY_DIR/.." || true)
[ -n "$APP_VERSION" ] || APP_VERSION=unknown

# --- 作ったものの一覧（--footprint） -----------------------------------------

# $1=.env $2=キー $3=既定値。.envになければ既定値を出す
env_or_default() {
  _v=$(env_get "$1" "$2")
  printf '%s' "${_v:-$3}"
}

footprint() {
  say 'インストーラーが作成したものの一覧です（何も削除しません）。'
  say ''
  say '設定ファイル（deploy/ の中）：'
  for f in "$ENV_FILE" "$LOCAL_FILE" "$STATE_DIR" "${UPDATE_STATE_DIR:-$DEPLOY_DIR/.update-state}"; do
    if [ -e "$f" ]; then say "  $f"; fi
  done
  say ''
  say 'データのディレクトリ（アンインストールでは、設定と作業データ、データベース、変換の作業領域、再生の一時ファイルを必ず削除し、全録の録画、変換済みの番組、バックアップは選択して削除します。削除すると取り消しできません）：'
  data=$(env_get "$ENV_FILE" MIRUNE_DATA_DIR)
  data=${data:-/var/lib/mirune}
  db=$(env_get "$ENV_FILE" MIRUNE_DB_DIR)
  # .envに書いていない置き場は、docker composeの既定（データの置き場の下）。同じパスは1回だけ出す
  {
    printf '%s\n' "$data" "${db:-$data}"
    printf '%s\n' "$(env_or_default "$ENV_FILE" MIRUNE_RING_ROOT "$data/ring")" \
      "$(env_or_default "$ENV_FILE" MIRUNE_ARCHIVE_ROOT "$data/archive")" \
      "$(env_or_default "$ENV_FILE" MIRUNE_BACKUP_ROOT "$data/backup")" \
      "$(env_or_default "$ENV_FILE" MIRUNE_WORK_ROOT "$data/work")" \
      "$(env_or_default "$ENV_FILE" MIRUNE_HLS_ROOT "$data/hls")"
  } | awk 'NF && !seen[$0]++' | while IFS= read -r d; do say "  $d"; done
  say "録画のバックアップ用の置き場所（アンインストールしても、中は削除しません）：$(env_or_default "$ENV_FILE" MIRUNE_EXPORT_ROOT "$data/export")"
  say ''
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 </dev/null; then
    say 'コンテナ：'
    # Dockerの版によって、--formatの先頭の空白が削られるため、字下げは出力のあとで付ける
    docker ps -a --filter label=com.docker.compose.project=mirune --format '{{.Names}}' 2>/dev/null </dev/null | sed 's/^/  /' || true
    say 'イメージ：'
    mirune_images "$DEPLOY_DIR" | sed 's/^/  /' || true
  else
    say 'コンテナとイメージ：Dockerに接続できないため表示できません。'
  fi
  say ''
  if command -v tailscale >/dev/null 2>&1; then
    say 'tailscale serveの設定：'
    tailscale serve status 2>/dev/null </dev/null | sed 's/^/  /' || true
    say ''
  fi
  say 'システム側のファイル（インストーラーが作成したもの。アンインストールで必ず削除するもの、選択して削除するもの、残るものがあります。手順書の9）：'
  for f in /etc/systemd/system/mirune-storage-watch.service /etc/systemd/system/mirune-storage-watch.timer \
    /etc/systemd/system/mirune-card-usbip.service /etc/modules-load.d/mirune-usbip.conf \
    /etc/systemd/system/docker.service.d/mirune-storage.conf /etc/apt/sources.list.d/docker.list \
    /etc/apt/keyrings/docker.asc /etc/apt/sources.list.d/nvidia-container-toolkit.list \
    /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg /etc/docker/daemon.json; do
    if [ -e "$(fs_path "$f")" ]; then say "  $f"; fi
  done
  if grep -qs "インストーラーが足しました" "$(fs_path /etc/fstab)"; then
    say '  /etc/fstab（インストーラーが追加した、録画用のディスクの行。印の注釈つき）'
  fi
  for k in ring archive backup; do
    case $k in
      ring) d=$(env_get "$ENV_FILE" MIRUNE_RING_ROOT) ;;
      archive) d=$(env_get "$ENV_FILE" MIRUNE_ARCHIVE_ROOT) ;;
      backup) d=$(env_get "$ENV_FILE" MIRUNE_BACKUP_ROOT) ;;
    esac
    if [ -n "$d" ] && [ -e "$d/.mirune-storage" ]; then say "  $d/.mirune-storage（置き場所の目印）"; fi
  done
  say '  dockerグループへのユーザーの追加と、/etc/docker/daemon.jsonに記述した設定は、アンインストールしても残ります。'
  say ''
  say '削除の手順は手順書（docs/runbook/install.md）の9を確認してください。'
}

if [ "$FOOTPRINT" -eq 1 ]; then
  reexec_in_docker_group "$SCRIPT_DIR/install.sh" "$ORIG_ARGS"
  footprint
  FINISHED=1
  exit 0
fi

# --- 0. 実行ユーザー ---------------------------------------------------------

step '実行ユーザーの確認'
if [ "$(id -u)" -eq 0 ]; then
  if [ -z "${SUDO_USER-}" ] || [ "$SUDO_USER" = root ]; then
    die 'rootのまま実行されています。Miruneの動作ユーザーにrootは使用できません。dockerグループの一般ユーザーで実行するか、sudo ./install.sh のように実行してください（手順書5）。'
  fi
  say "root（sudo）で実行されています。Miruneの動作ユーザーの既定値は、sudoを呼んだユーザー（$SUDO_USER）にします。"
fi
say "リポジトリ：$DEPLOY_DIR（バージョン：$APP_VERSION）"
# dockerグループに入っているが、ログインし直す前の状態（いまのプロセスに権限がない）なら、グループを付けて実行し直す
if [ "$(id -u)" -ne 0 ] && [ -z "${MIRUNE_INSTALL_REEXEC-}" ] && command -v docker >/dev/null 2>&1 &&
  command -v sg >/dev/null 2>&1 && ! process_in_docker_group && user_in_docker_group "$(id -un)" &&
  ! docker info >/dev/null 2>&1 </dev/null; then
  say 'このユーザーはdockerグループに追加されていますが、再度ログインする前の状態です。グループの権限を付与して、インストーラーを再実行します。'
  reexec_installer group
fi
fetch_sources || die 'リポジトリの中身を確認できませんでした。'
if env_version_conflict "$ENV_FILE"; then die "$ENV_VERSION_CONFLICT_TEXT"; fi

# --- 1. 前提の確認 -----------------------------------------------------------

DET_DVB=no
DET_NODES=''
DET_NVIDIA_NODES=''
DET_CARD=no
HAS_NVIDIA=0
HAS_TOOLKIT=0
HAS_INTEL=0
HAS_AMD=0
RENDER_GID=''
# GPUのレンダーノードの名前（renderD128など）。IntelとAMDのGPUごと
INTEL_NODE=''
AMD_NODE=''
# 入れるもの（docs/design/installer.md §14）。DOCKER_PLANはengine（Docker EngineとCompose）かcompose（Composeのプラグインのみ）
DOCKER_PLAN=''
DOCKER_GROUP_ADD=0
TOOLKIT_PLAN=0
# 入れるチューナーのドライバー（空白区切り。earth_pt3 earth_pt1 px4_drv。docs/design/installer.md §20）と、OSのID
TUNER_DRIVER_PLAN=''
OS_ID=''
# 見つけたチューナーの機器（「機種|ドライバー」の行）と、そのうち仮想マシンにUSBで接続したもの
DET_TUNER_HW=''
DET_TUNER_VM=''
LOCAL_TUNERS_QUESTION='このマシンのチューナーを使用しますか？（yes / no）'
PLAN_COUNT=0
SETUP_USER=''
REPO_TARGET=''

# 入れるものを1行で示す
plan_item() {
  PLAN_COUNT=$((PLAN_COUNT + 1))
  if [ "$RPT_MODE" -eq 1 ]; then
    log_raw "導入：$1"
    rpt_add plan "$1"
  else
    say "  導入    $1"
  fi
}
TS_NAME=''
TS_CMD=''
TS_STATE=''

# $1=ポート。インストール済みのMiruneのコンテナが公開しているポートなら成功（範囲の公開も見る）
own_port() {
  [ -n "$OWN_PORTS" ] && ports_cover "$OWN_PORTS" "$1" >/dev/null
}

# $1=ポート $2=使っているプロセス。ほかのコンテナが公開していれば「コンテナ<名前>」、なければプロセスの名前
port_user() {
  _cn=$(ports_cover "$ALL_PORTS" "$1" || true)
  if [ -n "$_cn" ]; then printf 'コンテナ%s' "$_cn"; else printf '%s' "$2"; fi
}

port_hint() {
  _h="停止してから、もう一度実行してください（手順書8「ポートが使用されている」）。${1-}"
  if [ "$IS_WSL" -eq 1 ]; then
    _h="$_h Windows（WSL2）では、ほかのdistro（Docker Desktopなど）のコンテナのポートも、ここで使用されていると判定されることがあります。"
  fi
  printf '%s' "$_h"
}

# $1=ポート $2=Miruneが待ち受けるアドレス（127.0.0.1か0.0.0.0）。Mirune以外が、そのアドレスと取り合う形で使っていれば成功
port_taken() {
  port_listener "$1" "$2" >/dev/null && ! own_port "$1"
}

# $1=Miruneの待ち受けに使うポート $2=用途 $3=Miruneが待ち受けるアドレス（127.0.0.1か0.0.0.0） $4=別のポートにする方法（任意）。
# 取り合う形で使われていれば止まる理由に数える（tailnetのアドレスだけの待ち受けなどは、127.0.0.1とは取り合わない）
check_port() {
  port=$1
  proc=$(port_listener "$port" "$3") || { pass "ポート$port（$2）は空いています"; return 0; }
  if own_port "$port"; then
    pass "ポート$port（$2）は、インストール済みのMiruneが使用しています"
    return 0
  fi
  fail "ポート$port（$2）は、すでに$(port_user "$port" "$proc")が使用しています。" "$(port_hint "${4-}")"
}

# インストール済みの環境の検出（docs/design/installer.md §2.2）
detect_installed() {
  INSTALLED=0
  # このインストーラーが始めて、最後まで終わっていないインストール（完了の印がない）は、続きから進める。
  # 設定ファイルの秘密は引き継ぎ、できているものは飛ばす。インストール済みの環境の守りは、完了の印があるときのみ
  if [ -d "$STATE_DIR" ] && [ ! -f "$STATE_DIR/completed" ]; then
    info '前回のインストールが途中で停止しています。続きから進めます（できているものはスキップします。録画とデータベースには、インストールで作成したもの以外はありません）。'
    return 0
  fi
  why=''
  if [ -d "$STATE_DIR" ]; then why="$why 状態の記録"; fi
  if [ -f "$ENV_FILE" ]; then why="$why 設定ファイル（.env）"; fi
  if [ "$HAVE_DOCKER" -eq 1 ]; then
    c=$(docker ps -a --filter label=com.docker.compose.project=mirune -q 2>/dev/null </dev/null | head -n 1 || true)
    if [ -n "$c" ]; then why="$why Miruneのコンテナ"; fi
  fi
  dbd=$(env_get "$ENV_FILE" MIRUNE_DB_DIR)
  [ -n "$dbd" ] || dbd=$(env_get "$ENV_FILE" MIRUNE_DATA_DIR)
  [ -n "$dbd" ] || dbd=/var/lib/mirune
  if [ -f "$dbd/postgres/PG_VERSION" ]; then why="$why データベースのデータ"; fi
  if [ -n "$why" ]; then
    INSTALLED=1
    info "インストール済みの環境です（見つかったもの：${why# }）。録画とデータベースには触れません。"
  fi
}

# 仮想マシンのUSBのチューナーがあるときに使用するLOCAL_TUNERS（--set、--answers、回答の控え）。
# 回答がなければ、新しいインストールはno、インストール済みの環境は空（現在の動作を変えない）
vm_local_tuners() {
  _a=$(kv_get "$PRESETS" LOCAL_TUNERS)
  [ -n "$_a" ] || _a=$(kv_get "$(cat "$STATE_DIR/answers.env" 2>/dev/null || true)" LOCAL_TUNERS)
  if [ -n "$_a" ]; then
    norm_yesno "$_a" || true
  elif [ "$INSTALLED" -eq 0 ]; then
    echo no
  fi
}

# 見つけたチューナーに足りないドライバーを、導入するものに数える
plan_tuner_drivers() {
  need=$(tuner_drivers_needed "$DET_TUNER_HW")
  [ -n "$need" ] || return 0
  case "$OS_ID" in
    ubuntu | debian)
      TUNER_DRIVER_PLAN=$need
      for d in $need; do
        case "$d" in
          px4_drv) plan_item "チューナーのドライバー px4_drv $PX4_DRV_VERSION（PX系など。DKMSでこのマシンでビルドし、カーネルの更新にも追従します）" ;;
          *) plan_item "チューナーのドライバー $d（PT1・PT2・PT3。Linuxに含まれるものを読み込みます）" ;;
        esac
      done
      if printf '%s' "$need" | grep -q px4_drv && secure_boot_enabled; then
        warn 'Secure Bootが有効です。px4_drvを導入したあと、ドライバーの鍵の登録（再起動して「Enroll MOK」を選択する）が必要になることがあります（手順書3.5）。'
      fi
      ;;
    *)
      warn "チューナーの機器はありますが、ドライバーが導入されていません（$need）。このOSでは、インストーラーがドライバーを導入できません。手順書3.5に従って導入してください。"
      ;;
  esac
}

check_prerequisites() {
  # OS
  os=$(uname -s 2>/dev/null || true)
  arch=$(uname -m 2>/dev/null || true)
  osid=$(sed -n 's/^ID=//p' "${INSTALL_OS_RELEASE:-/etc/os-release}" 2>/dev/null | tr -d '"' | head -n 1 || true)
  IS_WSL=0
  if [ "$os" = Linux ] && is_wsl2; then IS_WSL=1; fi
  if [ "$os" = Linux ] && [ "$arch" = x86_64 ] && [ "$IS_WSL" -eq 1 ]; then
    pass "OS：Linux x86_64（${osid:-不明}）。Windows（WSL2）の上で動作しています"
    info 'Windowsの手順書は docs/runbook/install-windows.md です（以下の「手順書」の番号は、Linux版の docs/runbook/install.md のものです）。'
  elif [ "$os" = Linux ] && [ "$arch" = x86_64 ]; then
    pass "OS：Linux x86_64（${osid:-不明}）"
    case "$osid" in
      ubuntu | debian) ;;
      *) warn "このOS（${osid:-不明}）は動作確認していません。Ubuntu 24.04 LTSをおすすめします（手順書3.1）。" ;;
    esac
  else
    fail "このOSには対応していません（対応：Linuxのx86_64。検出：${os:-不明} ${arch:-不明}）。" '手順書3.1「OS」を確認してください。'
  fi

  # インストーラー自身の道具
  missing=''
  for tool in curl lsblk ss; do
    command -v "$tool" >/dev/null 2>&1 || missing="$missing $tool"
  done
  if [ -n "$missing" ]; then
    fail "次のプログラムが見つかりません：${missing# }" '手順書3.1の「必要なプログラム」に従って導入してください（lsblkはutil-linux、ssはiproute2）。'
  else
    pass '必要なプログラム（curl、lsblk、ss）があります'
  fi
  command -v lsusb >/dev/null 2>&1 || info 'lsusb（usbutils）がないため、カードリーダーを自動で検出できません。'

  # Docker（足りなければ、確かめてから入れる。入っているものは入れ替えない。docs/design/installer.md §14）
  HAVE_DOCKER=0
  DOCKER_PLAN=''
  DOCKER_GROUP_ADD=0
  TOOLKIT_PLAN=0
  TUNER_DRIVER_PLAN=''
  OS_ID=$osid
  PLAN_COUNT=0
  SETUP_USER=$(id -un)
  if [ "$(id -u)" -eq 0 ]; then SETUP_USER=${SUDO_USER-}; fi
  REPO_TARGET=$(docker_repo_target || true)
  if ! command -v docker >/dev/null 2>&1; then
    conflicts=$(docker_conflicts)
    if [ "$IS_WSL" -eq 1 ]; then
      fail 'Dockerが見つかりません。' 'Windows側のインストーラーをもう一度実行すると導入されます（docs/runbook/install-windows.md）。'
    elif [ -n "$conflicts" ]; then
      fail "Dockerが見つかりませんが、Dockerと競合するパッケージ（${conflicts# }）が導入されています。インストーラーは置き換えません。" '手順書3.2「Docker」を確認して、どちらを使用するか決定してください。'
    elif [ -z "$REPO_TARGET" ]; then
      fail 'Dockerが見つかりません。このOSには、インストーラーがDockerをインストールできません（インストールできるのはUbuntuのLTSとDebian 12以降です）。' '手順書3.2「Docker」に従って導入してください。'
    else
      DOCKER_PLAN=engine
      plan_item 'Docker EngineとCompose（Docker公式の配布元から導入し、live-restoreを設定します）'
      if ! user_in_docker_group "$SETUP_USER"; then
        DOCKER_GROUP_ADD=1
        plan_item "ユーザー（$SETUP_USER）をdockerグループに追加します"
      fi
    fi
  elif ! docker info >/dev/null 2>&1 </dev/null; then
    if [ "$(id -u)" -ne 0 ] && ! user_in_docker_group "$SETUP_USER"; then
      DOCKER_GROUP_ADD=1
      plan_item "ユーザー（$SETUP_USER）をdockerグループに追加します（現在はこのユーザーでDockerを操作できません）"
    else
      fail 'Dockerに接続できません。' 'Dockerが動作しているか確認してください（sudo systemctl enable --now docker。手順書3.2）。dockerグループに導入したばかりなら、再度ログインしてから実行してください。'
    fi
  else
    HAVE_DOCKER=1
    dv=$(docker version --format '{{.Server.Version}}' 2>/dev/null </dev/null || true)
    if [ -n "$dv" ] && version_ge "$dv" 24; then
      pass "Docker Engine $dv"
    else
      fail "Docker Engineが古いか、バージョンを確認できません（${dv:-不明}。24以上が必要です）。" '導入されているDockerは、インストーラーが更新しません（更新すると動作中のコンテナが停止するため）。手順書3.2に従って更新してください。'
    fi
    cv=$(docker compose version --short 2>/dev/null </dev/null || true)
    if [ -n "$cv" ] && version_ge "$cv" 2.20; then
      pass "Docker Compose $cv"
    elif [ "$IS_WSL" -eq 0 ] && [ -n "$REPO_TARGET" ] && pkg_installed docker-ce; then
      DOCKER_PLAN=compose
      plan_item "Docker Composeのプラグイン（Docker公式の配布元から。いま：${cv:-なし}。2.20以上が必要です。Docker Engineは再起動しません）"
    elif pkg_installed docker.io; then
      fail "Docker Composeが古いか、見つかりません（${cv:-なし}。2.20以上が必要です）。UbuntuやDebianの標準のDocker（docker.io）が導入されているため、インストーラーは置き換えません。" 'このDockerに合うComposeを追加するか（Ubuntuではsudo apt-get install docker-compose-v2）、手順書3.2に従ってDocker公式のものに置き換えてください。'
    else
      fail "Docker Composeが古いか、見つかりません（${cv:-なし}。2.20以上が必要です）。" '手順書3.2に従って、Docker公式の手順でComposeのプラグインを導入してください。'
    fi
    live=$(docker info --format '{{.LiveRestoreEnabled}}' 2>/dev/null </dev/null || true)
    if [ "$live" = true ]; then
      pass 'Dockerのlive-restoreが有効です'
    else
      warn 'Dockerのlive-restoreが有効ではありません。Dockerを更新・再起動すると、全録のコンテナも停止します（手順書3.2「live-restore」）。'
    fi
  fi

  load_disks

  # インストール済みかは、Dockerの保存場所の空きの扱いにも使うため、先に調べる
  detect_installed

  if [ "$HAVE_DOCKER" -eq 1 ]; then
    root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null </dev/null || true)
    if [ -n "$root" ]; then
      avail=$(disk_avail_kb "$root")
      if [ -n "$avail" ] && [ "$avail" -lt 20971520 ]; then
        low="Dockerの保存場所（$root）の空きが$(human_bytes $((avail * 1024))) しかありません。20 GB以上が必要です。"
        # イメージのbuildで増える分の20 GBなので、buildしない操作（compose.local.ymlや.envの作り直し）は止めない
        if [ "$INSTALLED" -eq 1 ] && { [ "$REGENERATE" -eq 1 ] || [ "$RECONFIGURE" -eq 1 ]; }; then
          warn "${low}この操作はbuildしないため進めます。更新の前に、次の整理で空き容量を確保してください：./update/update.sh（更新の最後に、使用していない古いイメージとビルドキャッシュを整理します）。"
        else
          fail "$low" 'Miruneがインストールされているなら、./update/update.shを実行してください（更新の最後に、使用していない古いイメージとビルドキャッシュを整理します）。手動で整理するときは、docker image prune -a -f --filter until=12h と docker builder prune -f --filter until=24h です（Mirune以外で使用していないイメージも削除されます）。手順書3.3と8を確認してください。'
        fi
      else
        pass "Dockerの保存場所：$root（空き$(human_bytes $((${avail:-0} * 1024)))）"
      fi
      if [ "$(kind_of_path "$root")" = hdd ]; then
        warn "Dockerの保存場所（$root）がHDDと判定されました。録画と競合するため、SSDに配置することをおすすめします（手順書3.3）。"
      fi
    fi
  fi

  # GPU
  HAS_NVIDIA=0
  HAS_NVIDIA_NO_DRIVER=0
  HAS_TOOLKIT=0
  HAS_INTEL=0
  HAS_AMD=0
  INTEL_NODE=''
  AMD_NODE=''
  nv=''
  if nvsmi=$(nvidia_smi_cmd); then
    nv=$("$nvsmi" --query-gpu=name,driver_version --format=csv,noheader 2>/dev/null </dev/null | head -n 1 || true)
  fi
  if [ -n "$nv" ]; then
    HAS_NVIDIA=1
    runtimes=''
    if [ "$HAVE_DOCKER" -eq 1 ]; then runtimes=$(docker info --format '{{json .Runtimes}}' 2>/dev/null </dev/null || true); fi
    case "$runtimes" in
      *nvidia*) HAS_TOOLKIT=1 ;;
    esac
    if [ "$HAS_TOOLKIT" -eq 0 ] && command -v nvidia-ctk >/dev/null 2>&1; then HAS_TOOLKIT=1; fi
    if [ "$HAS_TOOLKIT" -eq 1 ]; then
      pass "NVIDIAのGPU：$nv（Container Toolkitあり）"
    elif [ "$(kv_get "$PRESETS" GPU)" = none ]; then
      warn "NVIDIAのGPU（$nv）がありますが、Container Toolkitが導入されていません。GPUを使用しない指定のため進めます（変換は動作しません）。"
    elif [ "$IS_WSL" -eq 1 ]; then
      fail "NVIDIAのGPU（$nv）はありますが、このdistroにNVIDIA Container Toolkitが導入されていません。" 'Windows側のインストーラーをもう一度実行すると導入されます。ドライバはWindows側のものを使用するため、distroの中にLinux用のドライバは導入しないでください。'
    elif [ -n "$REPO_TARGET" ]; then
      TOOLKIT_PLAN=1
      pass "NVIDIAのGPU：$nv"
      plan_item 'NVIDIA Container Toolkit（NVIDIA公式の配布元から導入し、Dockerに登録します。動作中のコンテナは停止しません）'
    else
      fail "NVIDIAのGPU（$nv）はありますが、Container Toolkitが導入されていません。" '手順書3.4「NVIDIA」に従って導入してください（変換にGPUが必要です）。'
    fi
  elif [ "$IS_WSL" -eq 0 ] && nvidia_pci_present; then
    HAS_NVIDIA_NO_DRIVER=1
    warn 'NVIDIAのGPUがありますが、ドライバが導入されていません（nvidia-smiが動作しません）。インストーラーはドライバを導入しません。手順書3.4に従ってドライバを導入し、再起動してから、もう一度実行してください（導入するまでは変換が動作しません）。'
  fi
  dri=$(dev_path /dev/dri)
  # Windows（WSL2）の /dev/dri は、どのGPUでもWindowsの仮想のGPU（d3d12）なので、IntelとAMDのGPUとはみなさない。
  # それ以外は、レンダーノードに付いたGPUのPCIのベンダーで見分ける（仮想マシンの仮想のGPUはどちらでもない。docs/design/encoders.md §7）
  if [ "$HAS_NVIDIA" -eq 0 ] && [ "$IS_WSL" -eq 0 ] && [ -d "$dri" ]; then
    INTEL_NODE=$(find_gpu_render_node 0x8086)
    AMD_NODE=$(find_gpu_render_node 0x1002)
    if [ -n "$INTEL_NODE" ] || [ -n "$AMD_NODE" ]; then
      RENDER_GID=$(getent group render 2>/dev/null </dev/null | cut -d: -f3 || true)
      if [ -z "$RENDER_GID" ]; then
        warn 'renderのグループが見つかりません（getent group render）。GPUのデバイスをコンテナからアクセスできないことがあります。GPUのドライバーが導入されているか確認してください。'
      fi
    fi
    if [ -n "$INTEL_NODE" ]; then
      HAS_INTEL=1
      pass 'IntelのGPU（/dev/dri）があります（変換と再生にQSVとVA-APIを使用します）'
    fi
    if [ -n "$AMD_NODE" ]; then
      HAS_AMD=1
      pass 'AMDのGPU（/dev/dri）があります（変換と再生にVA-APIを使用します）'
    fi
    if [ "$HAS_INTEL" -eq 0 ] && [ "$HAS_AMD" -eq 0 ] && has_render_node "$dri"; then
      info '/dev/dri はありますが、IntelとAMDのGPUではありません（仮想マシンの仮想のGPUなど）。GPUを使用する変換には使用しません。'
    fi
  fi
  if [ "$HAS_NVIDIA" -eq 0 ] && [ "$HAS_INTEL" -eq 0 ] && [ "$HAS_AMD" -eq 0 ] && [ "$HAS_NVIDIA_NO_DRIVER" -eq 0 ]; then
    if [ "$IS_WSL" -eq 1 ]; then
      warn 'NVIDIAのGPUが見つかりません。Windows（WSL2）では、変換はNVIDIAのGPUのみ使用できます（Windows側にNVIDIAのドライバを導入してください）。全録とDR（放送画質）の再生は利用できます。'
    else
      warn 'GPUが見つかりません。変換（HEVCへの置き換え）は、設定の「変換」でソフトウェアを選択すると動作します（時間がかかり、すべての番組には追いつかないことがあります）。全録とDR（放送画質）の再生は利用できます。'
    fi
  fi

  # NVIDIAのGPUのデバイス（composeに明記する。detect_nvidia_nodesの注釈）
  DET_NVIDIA_NODES=$(detect_nvidia_nodes)

  # チューナーとカードリーダー
  DET_DVB=no
  if detect_dvb; then DET_DVB=yes; fi
  DET_NODES=$(detect_tuner_nodes)
  DET_CARD=no
  if detect_card_reader; then DET_CARD=yes; fi
  DET_TUNER_HW=''
  if [ "$IS_WSL" -eq 0 ]; then DET_TUNER_HW=$(detect_tuner_hw | sort -u); fi
  if [ -n "$DET_TUNER_HW" ]; then
    pass "チューナーの機器：$(printf '%s\n' "$DET_TUNER_HW" | awk -F'|' 'NF { printf "%s%s", (n++ ? "、" : ""), $1 }')"
  fi
  DET_TUNER_VM=''
  if [ -n "$DET_TUNER_HW" ]; then DET_TUNER_VM=$(usb_tuner_in_vm); fi
  if [ -n "$DET_TUNER_VM" ]; then
    LOCAL_TUNERS_QUESTION='このマシンのチューナーを使用しますか？（仮想マシンでは推奨しません。yes / no）'
    warn "$(usb_tuner_vm_message "$DET_TUNER_VM")"
  fi
  # このマシンのチューナーを使用しない仮想マシンには、ドライバーを導入しない
  if [ -z "$DET_TUNER_VM" ] || [ "$(vm_local_tuners)" != no ]; then plan_tuner_drivers; fi
  if [ "$DET_DVB" = yes ]; then
    pass 'チューナー：DVBのデバイス（/dev/dvb）があります'
  fi
  if [ -n "$DET_NODES" ]; then
    n=$(printf '%s\n' "$DET_NODES" | awk 'NF' | wc -l | tr -d ' ')
    pass "チューナー：専用のデバイスが${n}個あります"
    case "$DET_NODES" in
      *px4video* | *pxmlt* | *pxm1ur* | *pxs1ur* | *isdb*) warn 'USBのチューナーは、抜き差しでデバイスが削除されます。デバイスが無い状態で起動すると、全録のコンテナが起動できなくなります。' ;;
    esac
  fi
  if [ "$DET_DVB" = no ] && [ -z "$DET_NODES" ] && [ -z "$DET_TUNER_HW" ]; then
    info 'このマシンにチューナーはありません。チューナーのあるマシン（Mirakurunまたはmirakc）は、初期設定で登録します。'
  fi
  if [ "$DET_CARD" = yes ]; then
    if host_pcscd_active; then
      fail 'このマシンのpcscdが動作しています。コンテナの中のpcscdとカードリーダーの使用が競合し、復号できなくなります。' 'sudo systemctl disable --now pcscd.socket pcscd.serviceを実行してください（手順書3.6）。'
    else
      pass 'カードリーダー：USBのカードリーダーがあります（このマシンのpcscdは停止しています）'
    fi
  else
    if host_pcscd_active; then
      warn 'このマシンのpcscdが動作しています。カードリーダーを接続する前に停止してください：sudo systemctl disable --now pcscd.socket pcscd.service（手順書3.6）。'
    fi
    if [ "$IS_WSL" -eq 1 ]; then
      info 'カードリーダーは接続されていません。チューナーのあるマシンで復号する構成のみ使用できます。' 'Windows（WSL2）の録画サーバーには、チューナーもカードリーダーも接続しません。カードリーダーはチューナーPCに接続してください。'
    else
      info 'カードリーダーは接続されていません。チューナーのあるマシンで復号する構成のみ使用できます。'
    fi
  fi
  _cdata=$(env_get "$ENV_FILE" MIRUNE_DATA_DIR || true)
  if card_usbip_leftover "${_cdata:-/var/lib/mirune}"; then
    warn 'LAN越しのカードリーダーは廃止しました。待機のサービス（mirune-card-usbip.service）と接続の設定は、インストールのときに削除します。カードリーダーは、チューナーPCかこのマシンに接続してください。'
  fi

  # ディスク（録画用のディスクの候補は、新しく入れるときだけ。docs/design/installer.md §16）
  other=$(printf '%s' "$DISKS" | awk -F'|' '$1 != "/"' | wc -l | tr -d ' ')
  can_prepare=0
  if [ "$IS_WSL" -eq 0 ] && [ "$INSTALLED" -eq 0 ]; then
    cands=$(disk_candidates)
    _rows=$(printf '%s\n' "$cands" | awk -F'|' '$1 == "mount" || $1 == "blank"')
    while IFS= read -r row; do
      case "$row" in
        mount*) info "録画に使用できるディスク：$(disk_describe "$row")。インストールを開始すると、使用するかを確認します。" ;;
        blank*) info "未使用のディスク：$(disk_describe "$row")。インストールを開始すると、フォーマットして使用するかを確認します（中身はすべて削除されます）。" ;;
      esac
    done <<EOF
$_rows
EOF
    if printf '%s\n' "$cands" | grep -q '^mount|\|^blank|'; then can_prepare=1; fi
  fi
  if [ "$other" -eq 0 ]; then
    if [ "$IS_WSL" -eq 1 ]; then
      warn '録画用のディスクが接続されていません。Windows側のインストーラーで録画用のディスクを選択すると、ここに表示されます。'
    elif [ "$can_prepare" -eq 1 ]; then
      info 'ルート以外にマウント済みのディスクはありません。上記のディスクは、インストールの途中で録画用に準備できます。'
    else
      # --checkのみ「要対応」にする（実行では、バックアップの置き場の質問で、別の場所（NFSなど）や許す答えを選べる）
      if [ "$CHECK_ONLY" -eq 1 ] && [ "$INSTALLED" -eq 0 ] && [ -z "$(kv_get "$PRESETS" BACKUP_ROOT)" ] \
        && [ "$(kv_get "$PRESETS" ALLOW_BACKUP_SAME_DISK)" != yes ]; then
        fail 'ルート以外のディスクがマウントされていません。バックアップの保存先には、データベースとは別のディスクが必要で、このままでは、インストールが停止します（手順書3.3）。' '別のディスクを接続するか、試験的に導入するのみなら --set ALLOW_BACKUP_SAME_DISK=yes を指定して実行してください（ディスクが壊れるとバックアップも失われます）。'
      elif [ -z "$(kv_get "$PRESETS" BACKUP_ROOT)" ] && { [ "$(kv_get "$PRESETS" ALLOW_BACKUP_SAME_DISK)" = yes ] ||
        { [ -z "$(kv_get "$PRESETS" ALLOW_BACKUP_SAME_DISK)" ] && [ "$(env_get "$ENV_FILE" MIRUNE_ALLOW_BACKUP_SAME_DISK)" = yes ]; }; }; then
        warn 'ルート以外のディスクがマウントされていません。バックアップを、データベースと同じディスクに配置します（試し用）。ディスクが壊れると、データベースもバックアップも失われます（手順書3.3）。'
      else
        warn 'ルート以外のディスクがマウントされていません。録画先とバックアップの保存先に、別のディスクが必要です（手順書3.3）。'
      fi
    fi
  else
    pass "ディスク：ルート以外に${other}個のマウントがあります"
  fi
  # Windows（WSL2）：セッションでマウントしたものが、Dockerを動かす側（systemd）からも見えるか
  if [ "$IS_WSL" -eq 1 ]; then
    hidden=''
    for mp in $(printf '%s' "$DISKS" | awk -F'|' '$1 != "/" { print $1 }'); do
      mount_visible_to_system "$mp/." >/dev/null || hidden="$hidden $mp"
    done
    if [ -n "$hidden" ]; then
      fail "次のディスクは、現在のセッションからは認識できますが、Miruneのコンテナを動作させる仕組み（Docker）からは認識できません：${hidden# }" "distroの /etc/fstab にマウントを記述し、WindowsのPowerShellでwsl --terminate ${WSL_DISTRO_NAME:-mirune}を実行してdistroを再起動してから、もう一度実行してください。"
    fi
  fi

  # ポート
  OWN_PORTS=''
  ALL_PORTS=''
  if [ "$HAVE_DOCKER" -eq 1 ]; then
    OWN_PORTS=$(docker ps --filter label=com.docker.compose.project=mirune --format '{{.Ports}}' 2>/dev/null </dev/null || true)
    ALL_PORTS=$(docker ps --format '{{.Names}} {{.Ports}}' 2>/dev/null </dev/null || true)
  fi
  if [ "$WEB_PORT_FIXED" -eq 0 ] && port_taken "$WEB_PORT" "$WEB_BIND"; then
    used=$WEB_PORT
    for p in 8731 8732 8733 8734 8735 8736 8737 8738 8739 8740; do
      if ! port_taken "$p" "$WEB_BIND"; then
        WEB_PORT=$p
        info "ポート${used}は、ほかのプログラムが使用しているため、画面のポートに${WEB_PORT}を提案します（質問で変更できます）。"
        break
      fi
    done
  fi
  check_port "$WEB_PORT" '画面' "$WEB_BIND" '別のポートを使用するには --set HTTP_PORT=番号 を指定してください。'
  check_port 40773 '予約・視聴' 127.0.0.1

  # メモリ・CPU・時刻
  mem_kb=$(awk '/^MemTotal:/ { print $2 }' "${INSTALL_MEMINFO:-/proc/meminfo}" 2>/dev/null || true)
  if [ -n "$mem_kb" ] && [ "$mem_kb" -lt 3500000 ]; then
    warn "メモリが$(human_bytes $((mem_kb * 1024))) です。4 GB以上の割り当てが必要で、8 GB以上をおすすめします（手順書2）。"
  else
    pass "メモリ：$(human_bytes $((${mem_kb:-0} * 1024)))"
  fi
  cpus=$(nproc 2>/dev/null || echo 1)
  if [ "$cpus" -lt 2 ]; then
    warn "CPUが${cpus}コアです。2コア以上をおすすめします（手順書2）。"
  else
    pass "CPU：${cpus}コア"
  fi
  ntp=$(timedatectl show -p NTPSynchronized 2>/dev/null </dev/null | sed 's/.*=//' || true)
  if [ "$ntp" = no ]; then
    warn '時刻が同期されていません。番組の時刻がずれます（手順書3.1「時刻」）。'
  fi

  # Tailscale（任意。tailscale serveでHTTPSを付けて開く道の1つ）
  TS_CMD=$(tailscale_cmd || true)
  if [ -n "$TS_CMD" ]; then
    TS_STATE=$(tailscale_backend_state || true)
    if [ "$TS_STATE" = Running ]; then TS_NAME=$(tailscale_dnsname || true); fi
  fi
  if [ -n "$TS_NAME" ]; then
    pass "Tailscale：$TS_NAME（tailscale serveでHTTPSでアクセスできます）"
  elif [ -n "$TS_CMD" ]; then
    info 'Tailscaleにログインしていません。なくてもLANからアクセスできます。tailscale serveを使用するときは、インストールの最後にログインの手順を案内します（手順書3.7）。'
  else
    info 'Tailscaleは見つかりません。なくてもLANからアクセスできます（HTTPSで開くときは手順書3.7）。'
  fi
}

# 始める・書き換える前の確認。$1=質問 $2=「いいえ」のときの文。文字では n / no 以外は「はい」
confirm_or_die() {
  if [ "$TUI" -eq 1 ]; then
    ask_yes "$1" yes
    [ "$REPLY_YN" = yes ] || die "$2"
    return 0
  fi
  printf '%s [Y/n] ' "$1"
  reply=''
  read -r reply || die '入力が閉じられています。進めるには --yesを指定してください。'
  case "$reply" in n | N | no | No) die "$2" ;; esac
}

# $1=質問 $2=既定（yes / no）。答えをREPLY_YNに入れる
ask_yes() {
  if [ "$TUI" -eq 1 ]; then
    tui_ask '' "$1" "$2" yesno
    REPLY_YN=$REPLY
    log_raw "答え：$1 $REPLY_YN"
    return 0
  fi
  if [ "$2" = yes ]; then _h='Y/n'; else _h='y/N'; fi
  _tries=0
  while :; do
    printf '%s [%s] ' "$1" "$_h"
    _r=''
    read -r _r || die '入力が閉じられています。質問に回答せずに進めるには --yesを指定してください。'
    [ -n "$_r" ] || _r=$2
    if REPLY_YN=$(norm_yesno "$_r"); then
      log_raw "答え：$1 $REPLY_YN"
      return 0
    fi
    say '  yesかnoで回答してください。'
    _tries=$((_tries + 1))
    [ "$_tries" -lt 3 ] || die '回答が正しくないまま3回になったため停止します。'
  done
}

# $1=鍵 $2=分け（mount / blank） $3=候補。鍵のデバイス名（カンマ区切り）を確かめて、空白区切りで出す
disk_preset() {
  _v=$(kv_get "$PRESETS" "$1")
  [ "$_v" != none ] || return 0
  for _d in $(printf '%s' "$_v" | tr ',' ' '); do
    _d=${_d#/dev/}
    if ! printf '%s\n' "$3" | awk -F'|' -v c="$2" -v d="$_d" '$1 == c && $2 == d { f = 1 } END { exit !f }'; then
      _list=$(printf '%s\n' "$3" | awk -F'|' -v c="$2" '$1 == c { printf " %s", $2 }')
      die "${1}のデバイス（$_d）は、$(if [ "$2" = mount ]; then echo '録画に使用できるフォーマット済みのディスク'; else echo '未使用のディスク'; fi)ではありません（候補：${_list# }）。"
    fi
    printf '%s ' "$_d"
  done
}

# 録画用のディスクを用意する（docs/design/installer.md §16）。フォーマット済みのものはマウントし、何も入っていないものは
# 確かめてからフォーマットしてマウントする。マウントした場所（--dry-runでは、マウントする予定の場所）をNEW_MOUNTSに入れる
NEW_MOUNTS=''
prepare_disks() {
  cands=$(disk_candidates)
  shows=$(printf '%s\n' "$cands" | awk -F'|' '$1 == "show" && $10 !~ /^mounted:/')
  if ! printf '%s\n' "$cands" | grep -q '^mount|\|^blank|' && [ -z "$shows" ]; then
    [ -z "$(kv_get "$PRESETS" MOUNT_DISKS)$(kv_get "$PRESETS" FORMAT_DISKS)" ] ||
      [ "$(kv_get "$PRESETS" MOUNT_DISKS)$(kv_get "$PRESETS" FORMAT_DISKS)" = none ] ||
      die 'MOUNT_DISKSかFORMAT_DISKSが指定されていますが、録画に使用できるディスクが見つかりません。'
    return 0
  fi
  say ''
  say '録画用のディスクの候補です（OSがインストールされているディスク、LVM・RAIDの部品、小さいものは表示しません）。'
  printf '%s\n' "$cands" | while IFS= read -r row; do
    case "$row" in
      mount*) say "  使用できる     $(disk_describe "$row")" ;;
      blank*) say "  空          $(disk_describe "$row")" ;;
      show*)
        case "${row##*|}" in mounted:*) continue ;; esac
        say "  使用できません $(disk_describe "$row")：$(disk_reason "${row##*|}")"
        ;;
    esac
  done
  say '  RAIDやLVMを組む、ネットワークの保存先（NFSなど）を使用するときは、先に準備してから実行してください（手順書3.3）。'

  others=$(printf '%s' "$DISKS" | awk -F'|' '$1 != "/"' | wc -l | tr -d ' ')
  mount_sel=''
  if [ -n "$(kv_get "$PRESETS" MOUNT_DISKS)" ]; then
    mount_sel=$(disk_preset MOUNT_DISKS mount "$cands")
  elif [ "$PROMPT" -eq 1 ]; then
    mdef=no
    if [ "$others" -eq 0 ]; then mdef=yes; fi
    for d in $(printf '%s\n' "$cands" | awk -F'|' '$1 == "mount" { print $2 }'); do
      row=$(printf '%s\n' "$cands" | awk -F'|' -v d="$d" '$1 == "mount" && $2 == d')
      ask_yes "$(disk_describe "$row") を録画に使用しますか？（中身は削除せずにマウントします。yes / no）" "$mdef"
      if [ "$REPLY_YN" = yes ]; then mount_sel="$mount_sel $d"; fi
    done
  elif printf '%s\n' "$cands" | grep -q '^mount|'; then
    say '  --yesのため、ディスクはマウントしません。使用するときは --set MOUNT_DISKS=デバイス名 を指定してください。'
  fi

  format_sel=''
  if [ -n "$(kv_get "$PRESETS" FORMAT_DISKS)" ]; then
    format_sel=$(disk_preset FORMAT_DISKS blank "$cands")
  elif [ "$PROMPT" -eq 1 ]; then
    for d in $(printf '%s\n' "$cands" | awk -F'|' '$1 == "blank" { print $2 }'); do
      row=$(printf '%s\n' "$cands" | awk -F'|' -v d="$d" '$1 == "blank" && $2 == d')
      ask_yes "$(disk_describe "$row") をext4にフォーマットして、録画に使用しますか？（中身はすべて削除されます。yes / no）" no
      [ "$REPLY_YN" = yes ] || continue
      typed=''
      if [ "$TUI" -eq 1 ]; then
        tui_ask '' "確認のため、デバイス名（$d）をそのまま入力してください（中身はすべて削除されます）" '' text
        typed=$REPLY
      else
        printf '確認のため、デバイス名（%s）をそのまま入力してください： ' "$d"
        read -r typed || die '入力が閉じられています。'
      fi
      if [ "$typed" = "$d" ]; then
        format_sel="$format_sel $d"
      else
        say "  入力（$typed）が$dと一致しないため、フォーマットしません。"
      fi
    done
  elif printf '%s\n' "$cands" | grep -q '^blank|'; then
    say '  --yesのみでは、ディスクをフォーマットしません。フォーマットするときは --set FORMAT_DISKS=デバイス名 を指定してください（中身はすべて削除されます）。'
  fi

  [ -n "$mount_sel$format_sel" ] || return 0
  planned=''
  for d in $mount_sel; do
    row=$(printf '%s\n' "$cands" | awk -F'|' -v d="$d" '$1 == "mount" && $2 == d')
    fs=$(printf '%s' "$row" | cut -d'|' -f6)
    uuid=$(printf '%s' "$row" | cut -d'|' -f7)
    mp=$(next_mountpoint "$planned")
    planned="$planned $mp"
    if [ "$DRY_RUN" -eq 1 ]; then
      say "  /dev/$d を $mp にマウントします（/etc/fstab に UUID=$uuid $mp $fs $(fstab_options "$fs" | sed 's/ / 0 /') を追加します。--dry-runのため、していません）。"
    else
      add_fstab_and_mount "/dev/$d" "$uuid" "$fs" "$mp"
    fi
    NEW_MOUNTS="$NEW_MOUNTS $mp"
  done
  for d in $format_sel; do
    mp=$(next_mountpoint "$planned")
    planned="$planned $mp"
    label=mirune-$(basename "$mp")
    if [ "$DRY_RUN" -eq 1 ]; then
      say "  /dev/$d をフォーマットして $mp にマウントします（sfdisk でGPTのパーティションを1つ、mkfs.ext4 -L $label、/etc/fstab に追加する。--dry-runのため、していません）。"
    else
      format_blank_disk "$d" "$label"
      uuid=$(run_priv_quiet blkid -p -s UUID -o value "/dev/$FORMATTED_PART" 2>/dev/null </dev/null || true)
      [ -n "$uuid" ] || die "/dev/$FORMATTED_PART のUUIDの読み取りに失敗しました。フォーマットは完了しています。もう一度実行すると、録画に使用できるディスクとして表示されます。"
      add_fstab_and_mount "/dev/$FORMATTED_PART" "$uuid" ext4 "$mp"
    fi
    NEW_MOUNTS="$NEW_MOUNTS $mp"
  done
  NEW_MOUNTS=${NEW_MOUNTS# }
  if [ "$DRY_RUN" -eq 0 ]; then load_disks; fi
}

# 足りない前提（DockerとCompose、dockerグループ、NVIDIA Container Toolkit）を、確かめてから入れる（docs/design/installer.md §14）。
# 入れたら、前提の確認からやり直すため、インストーラーを最初から実行し直す
setup_prerequisites() {
  step '不足しているものの準備（管理者の権限が必要です）'
  if [ "${MIRUNE_INSTALL_REEXEC-}" = setup ]; then
    # 残りがチューナーのドライバーだけなら止めない（デバイスができるのに再起動が要る機種がある）
    if [ -z "$DOCKER_PLAN" ] && [ "$DOCKER_GROUP_ADD" -eq 0 ] && [ "$TOOLKIT_PLAN" -eq 0 ]; then
      warn 'チューナーのデバイスが、まだ見つかりません。再起動してから ./install/install.sh --regenerate-compose を実行すると、このマシンのチューナーを使用できるようになります（手順書3.5）。'
      return 0
    fi
    die '導入したあとに再実行しましたが、まだ不足しているものがあります（上の「導入」）。手順書3.2・3.4を参照して確認してください。'
  fi
  # shellcheck disable=SC2086 # 「OS 名前」を2つに分ける
  set -- $REPO_TARGET
  repo_os=${1-}
  repo_code=${2-}
  pkgs=''
  case "$DOCKER_PLAN" in
    engine) pkgs='docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin' ;;
    compose) pkgs='docker-compose-plugin docker-buildx-plugin' ;;
  esac
  if [ "$TOOLKIT_PLAN" -eq 1 ]; then pkgs="$pkgs nvidia-container-toolkit"; fi
  pkgs=${pkgs# }
  if [ "$DRY_RUN" -eq 1 ]; then
    say '--dry-runのため、導入しません。導入するときに実行するコマンド：'
    for d in $TUNER_DRIVER_PLAN; do
      case "$d" in
        px4_drv)
          say "  px4_drv $PX4_DRV_VERSION の取得（github.com/tsukumijima/px4_drv のリリース。SHA-256を確認する）"
          say "  sudo apt-get install -y dkms linux-headers-$(uname -r)、linux-headersの総称のパッケージ、取得したpx4-drv-dkms_${PX4_DRV_VERSION}_all.deb"
          say '  sudo modprobe px4_drv'
          ;;
        *) say "  sudo modprobe $d（このカーネルになければ、Ubuntuではlinux-modules-extra-$(uname -r)を導入する）" ;;
      esac
    done
    if [ -n "$DOCKER_PLAN" ]; then
      say "  Dockerの配布元の登録（/etc/apt/keyrings/docker.asc、/etc/apt/sources.list.d/docker.list。https://download.docker.com/linux/$repo_os $repo_code stable）"
    fi
    if [ "$DOCKER_PLAN" = engine ]; then say '  /etc/docker/daemon.json に live-restore を記述する（なければ）'; fi
    if [ "$TOOLKIT_PLAN" -eq 1 ]; then
      say '  NVIDIAの配布元の登録（/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg、/etc/apt/sources.list.d/nvidia-container-toolkit.list）'
    fi
    if [ -n "$pkgs" ]; then
      say '  sudo apt-get update'
      say "  sudo apt-get install -y $pkgs"
    fi
    if [ "$DOCKER_PLAN" = engine ]; then say '  sudo systemctl enable --now docker.service'; fi
    if [ "$TOOLKIT_PLAN" -eq 1 ]; then
      say '  sudo nvidia-ctk runtime configure --runtime=docker'
      say '  sudo systemctl reload docker.service（再読み込みのみ。動作中のコンテナは停止しません）'
    fi
    if [ "$DOCKER_GROUP_ADD" -eq 1 ]; then say "  sudo usermod -aG docker $SETUP_USER"; fi
    # 録画用のディスクの扱いはDockerに依らないので、ここで示す（docs/design/installer.md §16.2）
    if [ "$INSTALLED" -eq 0 ] && [ "$IS_WSL" -eq 0 ]; then
      PROMPT=1
      if [ "$YES" -eq 1 ]; then PROMPT=0; fi
      prepare_disks
    fi
    say ''
    say '導入したあとの内容（置き場所、設定ファイル）は、導入してから --dry-runで確認してください。'
    finish
  fi

  PROMPT=1
  if [ "$YES" -eq 1 ]; then PROMPT=0; fi
  SAVED=''
  if [ -n "$DOCKER_PLAN" ] || [ "$DOCKER_GROUP_ADD" -eq 1 ]; then
    what=''
    case "$DOCKER_PLAN" in
      engine) what='Docker EngineとCompose（Docker公式の配布元から）を導入し' ;;
      compose) what='Docker Composeのプラグイン（Docker公式の配布元から）を導入し' ;;
    esac
    if [ "$DOCKER_GROUP_ADD" -eq 1 ]; then
      [ -z "$what" ] || what="$what、"
      what="${what}ユーザー（$SETUP_USER）をdockerグループに追加し"
      say "  dockerグループのユーザーは、管理者と同じ権限でDockerを操作できます。Miruneの動作と更新のコマンドに必要です。"
    fi
    ask INSTALL_DOCKER "${what}ます。よいですか？（yes / no）" yes yesno
    if [ "$A_INSTALL_DOCKER" = no ]; then
      FINISHED=1
      die 'Dockerを準備せずに終了します。手順書3.2に従って準備してから、もう一度実行してください。'
    fi
  fi
  if [ -n "$TUNER_DRIVER_PLAN" ]; then
    ask INSTALL_TUNER_DRIVER "このマシンのチューナーのドライバー（$TUNER_DRIVER_PLAN）を導入して読み込みます。よいですか？（yes / no）" yes yesno
    if [ "$A_INSTALL_TUNER_DRIVER" = no ]; then
      warn 'チューナーのドライバーを導入せずに進めます。このマシンのチューナーは、ドライバーを導入して ./install/install.sh --regenerate-compose を実行するまで使用できません（手順書3.5）。'
      TUNER_DRIVER_PLAN=''
      # ほかに入れるものがなければ、実行し直さずに進む
      if [ -z "$DOCKER_PLAN" ] && [ "$DOCKER_GROUP_ADD" -eq 0 ] && [ "$TOOLKIT_PLAN" -eq 0 ]; then return 0; fi
    fi
  fi
  if [ "$TOOLKIT_PLAN" -eq 1 ]; then
    ask INSTALL_NVIDIA_TOOLKIT 'NVIDIA Container Toolkit（NVIDIA公式の配布元から）を導入し、Dockerに登録して再読み込みします（動作中のコンテナは停止しません）。よいですか？（yes / no）' yes yesno
    if [ "$A_INSTALL_NVIDIA_TOOLKIT" = no ]; then
      FINISHED=1
      die 'NVIDIA Container Toolkitを導入せずに終了します。手順書3.4に従って導入するか、GPUを使用せずに進めるには --set GPU=none を指定してください。'
    fi
  fi

  if [ -n "$DOCKER_PLAN" ]; then setup_docker_repo "$repo_os" "$repo_code"; fi
  if [ "$DOCKER_PLAN" = engine ]; then write_daemon_json; fi
  if [ "$TOOLKIT_PLAN" -eq 1 ]; then
    if ! command -v gpg >/dev/null 2>&1; then
      say '  NVIDIAの配布元の鍵を読むためのプログラム（gnupg）を導入します。'
      apt_run update -q >/dev/null || die 'パッケージの一覧を取得できませんでした。インターネットに接続されているか確認してください。'
      apt_run install -y --no-install-recommends gnupg >/dev/null || die 'gnupgをインストールできませんでした。'
    fi
    setup_nvidia_repo
  fi
  if [ -n "$pkgs" ]; then
    say '  パッケージの一覧を更新しています。'
    apt_run update -q >/dev/null || die 'パッケージの一覧を取得できませんでした。インターネットに接続されているか確認してください。'
    say "  導入しています：$pkgs"
    # shellcheck disable=SC2086 # パッケージの名前を空白で分ける
    apt_run install -y $pkgs >/dev/null || die "パッケージ（$pkgs）をインストールできませんでした。上の表示で原因を確認してください。"
  fi
  if [ "$DOCKER_PLAN" = engine ]; then
    run_priv systemctl enable --now docker.service >/dev/null || die 'Dockerを起動できませんでした（journalctl -u dockerで原因を確認してください）。'
    say '  Docker EngineとComposeを導入しました。'
  elif [ "$DOCKER_PLAN" = compose ]; then
    say '  Docker Composeのプラグインを導入しました。'
  fi
  if [ "$TOOLKIT_PLAN" -eq 1 ]; then
    run_priv nvidia-ctk runtime configure --runtime=docker >/dev/null || die 'DockerにNVIDIA Container Toolkitを登録できませんでした。'
    # runtimesは読み直しで反映される。再起動しないので、動作中のコンテナ（ほかのプロジェクトのものも）は止まらない
    if run_priv systemctl reload docker.service >/dev/null; then
      say '  NVIDIA Container Toolkitを導入し、Dockerに登録しました（Dockerは再読み込みのみで、再起動していません）。'
    else
      warn 'Dockerの再読み込みに失敗しました。GPUの動作確認で、コンテナからGPUを認識できるかを確認します。'
    fi
  fi
  if [ "$DOCKER_GROUP_ADD" -eq 1 ]; then
    run_priv usermod -aG docker "$SETUP_USER" || die "ユーザー（$SETUP_USER）をdockerグループに追加できませんでした。"
    say "  ユーザー（$SETUP_USER）をdockerグループに追加しました。"
  fi
  if [ -n "$TUNER_DRIVER_PLAN" ]; then install_tuner_drivers "$TUNER_DRIVER_PLAN" "$OS_ID"; fi
  say ''
  say '準備ができました。前提の確認から、インストーラーを再実行します。'
  reexec_installer setup
}

if [ "$TUI" -eq 1 ] && [ -z "${MIRUNE_INSTALL_REEXEC-}" ]; then
  CURRENT='ようこそ'
  tui_message 'Miruneを、このマシンにインストールします。

  1. 前提の確認（OS、Docker、GPU、チューナー、カードリーダー、ディスク）
  2. 不足しているものの準備（Docker、NVIDIA Container Toolkit、チューナーのドライバー。確認してから導入します）
  3. 置き場所と使用方法の質問
  4. 内容の確認
  5. ビルドと起動、動作確認
  6. ブラウザで開くアドレスの案内

矢印キーで選択し、Enterで決定します。Escかキャンセルで中止できます（もう一度実行すると、続きから開始します）。
ブラウザで行う初期設定（局の検出や全録の設定）は、インストールが完了してから行います。'
fi
step '前提の確認'
RPT_MODE=1
check_prerequisites
RPT_MODE=0
rpt_print "$CHECK_ONLY"
CURRENT='前提の確認の結果'
if [ "$FAIL_COUNT" -gt 0 ]; then
  FINISHED=1
  tui_flush
  exit 1
fi
if [ "$CHECK_ONLY" -eq 1 ]; then
  say ''
  say '--checkのため、ここで終了します。何も変更していません。'
  tui_flush
  finish
fi
# 仮想マシンのUSBのチューナーは、ドライバーを導入するかが回答で決まるため、導入の前に聞く
if [ -n "$DET_TUNER_VM" ] && [ -z "$(kv_get "$PRESETS" LOCAL_TUNERS)" ] && [ "$YES" -eq 0 ] && [ "$REGENERATE" -eq 0 ] &&
  { [ "$INSTALLED" -eq 0 ] || [ "$RECONFIGURE" -eq 1 ]; }; then
  _planned=$(vm_local_tuners)
  _def=no
  if [ "$INSTALLED" -eq 1 ] && { [ "$DET_DVB" = yes ] || [ -n "$DET_NODES" ]; }; then _def=yes; fi
  SAVED=$(cat "$STATE_DIR/answers.env" 2>/dev/null || true)
  PROMPT=1
  ask LOCAL_TUNERS "$LOCAL_TUNERS_QUESTION" "$_def" yesno
  add_preset LOCAL_TUNERS "$A_LOCAL_TUNERS"
  # 導入のあとの実行し直しで、同じ質問をしない
  ORIG_ARGS="$ORIG_ARGS --set LOCAL_TUNERS=$A_LOCAL_TUNERS"
  if [ "$A_LOCAL_TUNERS" = yes ] && [ "$_planned" = no ]; then plan_tuner_drivers; fi
fi
if [ "$PLAN_COUNT" -gt 0 ]; then
  say ''
  say '導入するときは、確認してから実行します。'
fi
tui_flush
if [ "$PLAN_COUNT" -gt 0 ]; then
  setup_prerequisites
fi

# --- 2. 質問 -----------------------------------------------------------------

SAVED=''
if [ -f "$STATE_DIR/answers.env" ]; then SAVED=$(cat "$STATE_DIR/answers.env"); fi
SAVED="$SAVED
$(existing_answers "$ENV_FILE")"

PROMPT=1
if [ "$YES" -eq 1 ] || [ "$REGENERATE" -eq 1 ]; then PROMPT=0; fi
if [ "$INSTALLED" -eq 1 ] && [ "$RECONFIGURE" -eq 0 ]; then PROMPT=0; fi

show_disks() {
  say ''
  say '置き場所の候補です（種類は自動で判別しています。仮想ディスクは「不明」になることがあります）。'
  if [ -z "$DISKS" ]; then
    say '  （マウントされているディスクを検出できませんでした）'
    return 0
  fi
  printf '%s\n' "$DISKS" | while IFS='|' read -r mp kind size _name avail; do
    say "  $mp  $(kind_label "$kind")  容量$(human_bytes "$size")  空き$(human_bytes $((${avail:-0} * 1024)))"
  done
  say '  目安：放送画質は1局あたり約7.5 GB/時、変換済みは約2.3〜3.1 GB/時です。局数と日数は初期設定で決定するため、ここでは置き場所のみを決定します。'
  say '  データベースとDockerはSSD、全録の録画はHDD（またはネットワークの保存先）をおすすめします。容量のみで決定しないでください。'
}

step '質問'
if [ "$PROMPT" -eq 0 ]; then
  if [ "$INSTALLED" -eq 1 ] && [ "$RECONFIGURE" -eq 0 ]; then
    say 'インストール済みの環境のため、質問はせず、現在の設定を使用します（質問を再実行するには --reconfigure）。'
  else
    say '--yesのため、質問せずに既定値で進めます。'
  fi
fi
if [ "$INSTALLED" -eq 0 ] && [ "$IS_WSL" -eq 0 ] && [ "$REGENERATE" -eq 0 ]; then
  # 前の実行で用意した（マウントした）ディスクは覚えてある。マウントのあと、状態を書く前に止まっても、
  # やり直したときに、置き場所の既定がそのディスクのままになる（用意したあとは「使えるディスク」に出ないので）
  PREPARED_FILE=$STATE_DIR/prepared-mounts
  if [ -f "$PREPARED_FILE" ]; then
    # マウント先は空白を含まない
    # shellcheck disable=SC2013
    for pm in $(cat "$PREPARED_FILE"); do
      if awk -v t="$pm" '$2 == t { f = 1 } END { exit !f }' "$(proc_path /proc/self/mounts)" 2>/dev/null; then
        NEW_MOUNTS="${NEW_MOUNTS:+$NEW_MOUNTS }$pm"
        say "前の実行で準備した録画用のディスク（$pm）を、置き場所の既定に使用します。"
      fi
    done
  fi
  prepare_disks
  if [ "$DRY_RUN" -eq 0 ] && [ -n "$NEW_MOUNTS" ]; then
    mkdir -p "$STATE_DIR" && chmod 700 "$STATE_DIR" && printf '%s\n' "$NEW_MOUNTS" >"$PREPARED_FILE" || true
  fi
fi
show_disks

default_user=$(id -un)
if [ "$(id -u)" -eq 0 ]; then default_user=$SUDO_USER; fi
ask RUN_USER 'Miruneを動作させるユーザー' "$default_user" user
RUN_UID=$(id -u "$A_RUN_USER")
RUN_GID=$(id -g "$A_RUN_USER")

ask DATA_DIR '設定と作業データの置き場所（SSDをおすすめします）' /var/lib/mirune path
ask DB_DIR 'データベースの置き場所（SSD）' "$A_DATA_DIR" path

# インストール済みの環境では、いまの .envに書かれていない置き場は、docker composeの既定（データの置き場の下）が使われている。
# 勧める場所に変えると、録画やデータの場所が変わってしまうので、既定のままにする
if [ "$INSTALLED" -eq 1 ]; then
  ring_def=$A_DATA_DIR/ring
  archive_def=$A_DATA_DIR/archive
  backup_def=$A_DATA_DIR/backup
elif [ -n "$NEW_MOUNTS" ]; then
  # 用意したディスク：全録は1つ目、変換済みとバックアップは2つ目（なければ1つ目）
  first=${NEW_MOUNTS%% *}
  second=${NEW_MOUNTS#* }
  second=${second%% *}
  ring_def=$first/mirune/ring
  archive_def=$second/mirune/archive
  backup_def=$second/mirune/backup
else
  hdd=$(largest_disk hdd)
  [ -n "$hdd" ] || hdd=$(largest_disk unknown)
  if [ -n "$hdd" ]; then
    ring_def=$hdd/mirune/ring
    archive_def=$hdd/mirune/archive
    backup_def=$hdd/mirune/backup
  else
    ring_def=$A_DATA_DIR/ring
    archive_def=$A_DATA_DIR/archive
    backup_def=$A_DATA_DIR/backup
  fi
fi
ask RING_ROOT '全録の録画先（HDDをおすすめします）' "$ring_def" path
ask ARCHIVE_ROOT '変換済みの番組と、残した番組の保存先' "$archive_def" path
# バックアップの置き場は、データベースと別のディスクにする。同じディスクは、試しに入れる人が明示したときのみ許す
# （--set ALLOW_BACKUP_SAME_DISK=yes、または対話で「同じディスクに置く」と答える）。答えた直後に確かめ、全部の質問のあとでは止めない
same_disk_as_db() {
  _a=$(fs_id_of "$A_DB_DIR")
  [ -n "$_a" ] && [ "$_a" = "$(fs_id_of "$1")" ]
}
# $1=パス $2=おすすめの場所（利用者が答えていない既定値）なら1
backup_same_disk_reason() {
  if [ "${2-0}" = 1 ]; then
    printf 'おすすめの場所（%s）は、データベース（%s）と同じディスクのため使用できません。そのディスクが壊れるとバックアップも失うため、別のディスクが必要です（手順書3.3）。' "$1" "$A_DB_DIR"
  else
    printf 'バックアップの保存先（%s）が、データベースの置き場所（%s）と同じディスクです。そのディスクが壊れるとバックアップも失うため、別のディスクを指定してください（手順書3.3）。' "$1" "$A_DB_DIR"
  fi
}
ask_backup_root() {
  _preset=$(kv_get "$PRESETS" BACKUP_ROOT)
  _def=$backup_def
  if [ -z "$_preset" ] && [ -n "$(kv_get "$SAVED" BACKUP_ROOT)" ]; then _def=$(kv_get "$SAVED" BACKUP_ROOT); fi
  A_ALLOW_BACKUP_SAME_DISK=$(kv_get "$PRESETS" ALLOW_BACKUP_SAME_DISK)
  [ -n "$A_ALLOW_BACKUP_SAME_DISK" ] || A_ALLOW_BACKUP_SAME_DISK=$(kv_get "$SAVED" ALLOW_BACKUP_SAME_DISK)
  validate_answer yesno "${A_ALLOW_BACKUP_SAME_DISK:-no}" || die "ALLOW_BACKUP_SAME_DISKの指定が正しくありません。$(validate_hint yesno)"
  A_ALLOW_BACKUP_SAME_DISK=$ANSWER
  _is_default=0
  if [ -z "$_preset" ] && [ "$A_ALLOW_BACKUP_SAME_DISK" != yes ] && same_disk_as_db "$_def"; then _is_default=1; fi
  if [ "$_is_default" -eq 1 ] && [ "$PROMPT" -eq 1 ]; then
    # 通らない既定値は示さず、見出しを先に出して、下の聞き直しに進む
    say '設定と番組情報のバックアップの保存先（データベースとは別のディスク）'
    A_BACKUP_ROOT=$_def
  else
    ask BACKUP_ROOT '設定と番組情報のバックアップの保存先（データベースとは別のディスク）' "$_def" path
  fi
  _tries=0
  while [ "$A_ALLOW_BACKUP_SAME_DISK" != yes ] && same_disk_as_db "$A_BACKUP_ROOT"; do
    if [ -n "$_preset" ] || [ "$PROMPT" -eq 0 ]; then
      die "$(backup_same_disk_reason "$A_BACKUP_ROOT" "$_is_default")別のディスクの下のパスを --set BACKUP_ROOT=パス で指定してください。試験的に導入するのみなら --set ALLOW_BACKUP_SAME_DISK=yes で同じディスクを許可できます（ディスクが壊れるとバックアップも失われます）。"
    fi
    say "$(backup_same_disk_reason "$A_BACKUP_ROOT" "$_is_default")"
    _is_default=0
    [ "$_tries" -lt 3 ] || die '回答が正しくないまま3回になったため停止します。'
    _tries=$((_tries + 1))
    _reply=''
    if [ "$TUI" -eq 1 ]; then
      tui_ask '' '別のディスクの下のパスを入力してください（試験的に導入するのみなら「同じディスクに置く」と入力。ディスクが壊れるとバックアップも失われます）' '' text
      _reply=$REPLY
    else
      printf '別のディスクの下のパスを入力してください（試験的に導入するのみなら「同じディスクに置く」と入力。ディスクが壊れるとバックアップも失われます） '
      read -r _reply || die '入力が閉じられています。質問に回答せずに進めるには --yesを指定してください。'
    fi
    if [ "$_reply" = 同じディスクに置く ]; then
      A_ALLOW_BACKUP_SAME_DISK=yes
    elif validate_answer path "$_reply"; then
      A_BACKUP_ROOT=$ANSWER
    else
      say "  $(validate_hint path)"
    fi
  done
  log_raw "答え：BACKUP_ROOT=$A_BACKUP_ROOT ALLOW_BACKUP_SAME_DISK=$A_ALLOW_BACKUP_SAME_DISK"
}
ask_backup_root
ask WORK_ROOT '変換の作業領域' "$A_DATA_DIR/work" path
ask HLS_ROOT '再生の一時ファイルの置き場所' "$A_DATA_DIR/hls" path
# 録画のバックアップ用の置き場所（docs/design/export.md §2.1）。任意の機能のため質問はせず、--setか、前の答えか、データの置き場所の下にする。
# 前の答えを先にするのは、置き場所の下にNASをマウントする/etc/fstabの行が、前の場所を指しているため
A_EXPORT_ROOT=$(kv_get "$PRESETS" EXPORT_ROOT)
[ -n "$A_EXPORT_ROOT" ] || A_EXPORT_ROOT=$(kv_get "$SAVED" EXPORT_ROOT)
[ -n "$A_EXPORT_ROOT" ] || A_EXPORT_ROOT=$A_DATA_DIR/export
validate_answer path "$A_EXPORT_ROOT" || die "EXPORT_ROOTの指定が正しくありません（$A_EXPORT_ROOT）。$(validate_hint path)"
A_EXPORT_ROOT=$ANSWER
log_raw "答え：EXPORT_ROOT=$A_EXPORT_ROOT"

gpu_def=none
if [ "$HAS_NVIDIA" -eq 1 ] && [ "$HAS_TOOLKIT" -eq 1 ]; then
  gpu_def=nvidia
elif [ "$HAS_INTEL" -eq 1 ]; then
  gpu_def=intel
elif [ "$HAS_AMD" -eq 1 ]; then
  gpu_def=amd
fi
# インストール済みの環境では、.envの値ではなく、実際に動作している形を採る（.envのMIRUNE_WORKER_FLAVORは古いことがある）。
# 食い違うときは、黙って変えずに表示し、.envの値を実態に合わせる差分に出す
GPU_FROM_RUNNING=0
if [ "$INSTALLED" -eq 1 ]; then
  running_stack
  running_flavor
  if [ -n "$RUN_FLAVOR" ]; then
    case "$RUN_FLAVOR" in
      cpu) running_gpu=none ;;
      *) running_gpu=$RUN_FLAVOR ;;
    esac
    SAVED="$SAVED
GPU=$running_gpu"
    if [ -z "$(kv_get "$PRESETS" GPU)" ]; then GPU_FROM_RUNNING=1; fi
    env_flavor=$(env_get "$ENV_FILE" MIRUNE_WORKER_FLAVOR)
    if [ "${env_flavor:-cpu}" != "$RUN_FLAVOR" ]; then
      say "注意：変換の仕組みは${RUN_FLAVOR}の形で動作しています（根拠：$RUN_FLAVOR_SRC）。.envのMIRUNE_WORKER_FLAVOR（${env_flavor:-未指定}）と食い違っているため、動作している形を採り、.envの値を修正します。"
    fi
  fi
fi
if [ "$IS_WSL" -eq 1 ]; then
  ask GPU '変換に使用するGPU（nvidia / none）' "$gpu_def" choice:nvidia/none
else
  ask GPU '変換に使用するGPU（nvidia / intel / amd / none）' "$gpu_def" choice:nvidia/intel/amd/none
fi
case "$A_GPU" in
  nvidia)
    if [ "$HAS_NVIDIA" -ne 1 ]; then
      if [ "$GPU_FROM_RUNNING" -eq 1 ]; then
        warn 'NVIDIAのGPUが検出できません。動作している構成がnvidiaのため、その形のまま扱います（GPUを認識できているか確認してください。手順書3.4）。'
      else
        die 'GPUにnvidiaを指定されましたが、NVIDIAのGPUが見つかりません。'
      fi
    fi
    ;;
  intel)
    if [ ! -d "$(dev_path /dev/dri)" ]; then
      if [ "$GPU_FROM_RUNNING" -eq 1 ]; then
        warn 'IntelのGPU（/dev/dri）が検出できません。動作している構成がintelのため、その形のまま扱います。'
      else
        die 'GPUにintelを指定されましたが、/dev/dri が見つかりません。'
      fi
    fi
    ;;
  amd)
    if [ ! -d "$(dev_path /dev/dri)" ]; then
      if [ "$GPU_FROM_RUNNING" -eq 1 ]; then
        warn 'AMDのGPU（/dev/dri）が検出できません。動作している構成がamdのため、その形のまま扱います。'
      else
        die 'GPUにamdを指定されましたが、/dev/dri が見つかりません。'
      fi
    fi
    ;;
esac
if [ "$A_GPU" = none ] && { [ "$HAS_NVIDIA" -eq 1 ] || [ "$HAS_INTEL" -eq 1 ] || [ "$HAS_AMD" -eq 1 ]; }; then
  warn 'GPUを使用しない設定です。変換は、設定の「変換」でソフトウェアを選択したときのみ動作します。'
fi

tuner_def=no
if [ "$DET_DVB" = yes ] || [ -n "$DET_NODES" ]; then tuner_def=yes; fi
# 仮想マシンのUSBのチューナーは、新しいインストールでは既定で使用しない
if [ -n "$DET_TUNER_VM" ] && [ "$INSTALLED" -eq 0 ]; then tuner_def=no; fi
ask LOCAL_TUNERS "$LOCAL_TUNERS_QUESTION" "$tuner_def" yesno
# 受信できる局の検出は、新しく入れるとき、チューナーが見つかったときのみ聞く（入れたあとの実行は、一覧の確認のみ。docs/design/isdb-scanner.md §3）
A_SCAN_CHANNELS=no
if [ "$A_LOCAL_TUNERS" = yes ] && [ "$INSTALLED" -eq 0 ] && { [ "$DET_DVB" = yes ] || [ -n "$DET_NODES" ]; }; then
  ask SCAN_CHANNELS '受信できる局をいま検出しますか？（約6分。アンテナ線をチューナーに接続してから行ってください。あとでブラウザの初期設定でも検出できます。yes / no）' yes yesno
fi
# LAN越しのカードリーダー（remote）は廃止した（docs/design/tuner-pc-decode.md §5）。前の答えや指定がremoteなら、noとして扱う。
# 設定の画面でLAN越しに切り替えていた環境（card-remote.confがある）も、同じく知らせる（設定は、このあとの移行で削除する）
if [ "$(kv_get "$PRESETS" CARD_READER)" = remote ]; then
  PRESETS="$PRESETS
CARD_READER=no"
  CARD_RETIRED=1
elif [ -z "$(kv_get "$PRESETS" CARD_READER)" ] && [ "$(kv_get "$SAVED" CARD_READER)" = remote ]; then
  SAVED="$SAVED
CARD_READER=no"
  CARD_RETIRED=1
elif [ -f "$A_DATA_DIR/mirakc-a/card-remote.conf" ]; then
  CARD_RETIRED=1
else
  CARD_RETIRED=0
fi
if [ "$CARD_RETIRED" -eq 1 ]; then
  warn 'LAN越しのカードリーダーは廃止しました。カードリーダーをチューナーPCかこのマシンに接続してください。'
fi
ask CARD_READER 'B-CASのカードリーダーはどこにありますか？（yes＝このマシンに接続している / no＝使用しない）' "$DET_CARD" cardplace
# 予約・視聴の仕組み（mirakc-b）を使うかは、初期設定の画面で決める（ここでは聞かない）。コンテナはいつも用意し、
# 初期設定が済むまでは待つだけで害がない。インストール済みの環境は、いまのまま（前に用意しないと答えた環境は、そのまま外れている）
A_MANAGE_B=yes
if [ "$INSTALLED" -eq 1 ]; then
  case ",$(env_get "$ENV_FILE" COMPOSE_PROFILES)," in
    *,managed-b,*) ;;
    *) A_MANAGE_B=no ;;
  esac
fi
ask WORKER_NAME 'この録画サーバーの内部の名前（変更しなくてかまいません）' recording-server name
ask LAN_ACCESS 'LANのほかの端末（PC、スマホ、テレビ）から、ブラウザからアクセスできるようにしますか？（yes / no。noはこのマシンとtailscale serveからのみ）' yes yesno
WEB_ADDRESS=0.0.0.0
if [ "$A_LAN_ACCESS" = no ]; then
  WEB_ADDRESS=127.0.0.1
else
  # .envに特定のアドレス（192.0.2.10など）を書いてあれば、0.0.0.0に戻さない（手順書6.2）
  _cur_addr=$(env_get "$ENV_FILE" MIRUNE_HTTP_ADDRESS)
  case "$_cur_addr" in '' | 0.0.0.0 | 127.0.0.1) ;; *) WEB_ADDRESS=$_cur_addr ;; esac
fi
ask HTTP_PORT '画面のポート' "$WEB_PORT" port
if [ "$A_HTTP_PORT" != "$WEB_PORT" ] || [ "$WEB_ADDRESS" != "$WEB_BIND" ]; then
  if port_taken "$A_HTTP_PORT" "$WEB_ADDRESS"; then
    die "ポート${A_HTTP_PORT}は、ほかのプログラムが使用しています。別のポートを指定してください。"
  fi
  WEB_PORT=$A_HTTP_PORT
fi
ts_def=no
if [ "$TS_STATE" = Running ]; then ts_def=yes; fi
if [ "$IS_WSL" -eq 1 ]; then
  # Windows（WSL2）では、tailscale serveはWindows側（管理者）で設定する。Windows側のインストーラーが行う
  A_TAILSCALE_SERVE=no
elif [ -n "$TS_CMD" ]; then
  ask TAILSCALE_SERVE 'tailscale serveを設定して、Tailscaleに接続したPCやスマホからHTTPSでアクセスできるようにしますか？（yes / no。ログインしていなければ、最後にログインを案内します）' "$ts_def" yesno
else
  A_TAILSCALE_SERVE=no
fi
if [ "$A_GPU" = nvidia ]; then
  ask GPU_SMOKE_TEST 'GPUの動作確認のため、小さなイメージ（ubuntu:24.04）を取得してよいですか？（yes / no）' yes yesno
else
  A_GPU_SMOKE_TEST=no
fi
# 音声の文字起こし（docs/design/transcript-search.md §6の13・14、§7.1）。NVIDIAのGPUがあれば既定は「はい」、なければ選択できるが既定は「いいえ」。
# インストール済みの環境は、いまの状態が既定（質問をやり直しても、Enterで変わらない）。いまの状態は、askがSAVEDの答え（.envのCOMPOSE_PROFILES）から読む
asr_def=no
if [ "$A_GPU" = nvidia ]; then asr_def=yes; fi
asr_q='音声の文字起こしを追加しますか？番組の音声を文字にして、検索できるようにします。約5GBを取得します。'
if [ "$A_GPU" != nvidia ]; then asr_q="${asr_q}このPCでは処理に時間がかかり、すべての番組には追いつきません。"; fi
ask ASR "$asr_q" "$asr_def" yesno
ASR_WAS=no
case ",$(env_get "$ENV_FILE" COMPOSE_PROFILES)," in *,asr,*) ASR_WAS=yes ;; esac
A_ASR_REMOVE_MODELS=no
if [ "$ASR_WAS" = yes ] && [ "$A_ASR" = no ]; then
  ask ASR_REMOVE_MODELS "音声の文字起こしを取り外します。取得したモデル（約1.6GB。$A_DB_DIR/asr-models）も削除しますか？削除すると取り消しできません。残すと、あとで再度追加するときに再取得しません。" no yesno
fi
# 録画用のディスクの見張りは、システムのディスクと別のディスクの置き場があるときのみ意味がある
has_separate_disk_root() {
  for _r in "$A_RING_ROOT" "$A_ARCHIVE_ROOT" "$A_BACKUP_ROOT"; do
    on_root_fs "$_r" || return 0
  done
  return 1
}
# 録画用のディスクの見張り（systemd。docs/design/installer.md §17.4）。Windows（WSL2）では置かない
A_STORAGE_WATCH=no
if [ "$IS_WSL" -eq 0 ] && [ "$INSTALLED" -eq 0 ] && [ "$REGENERATE" -eq 0 ] && has_separate_disk_root; then
  ask STORAGE_WATCH '録画用のディスクが外れたときにDiscordで通知し、復帰したらMiruneを起動する監視（systemdのタイマー）を配置しますか？（yes / no）' yes yesno
fi

# 新しいバージョンの取得元（docs/design/release-update.md §5.2）。REL_PROVIDERが空なら .envは変えない。
# .envに指定があれば聞かない（--set RELEASE_SOURCEのときのみ変える）。トークンは書かない
REL_PROVIDER='' REL_REPO='' REL_BASE_URL=''
rel_answer=$(kv_get "$PRESETS" RELEASE_SOURCE)
if [ -n "$rel_answer" ]; then
  validate_answer yesno "$rel_answer" || die "RELEASE_SOURCEの指定が正しくありません（$rel_answer）。$(validate_hint yesno)"
  if [ "$ANSWER" = no ]; then
    REL_PROVIDER=none
  elif ! release_source_of_tree "$DEPLOY_DIR"; then
    warn '新しいバージョンの取得元を推定できなかったため、設定しません。deploy/.envのMIRUNE_RELEASE_*を指定してください（deploy/.env.exampleに説明があります）。'
  fi
elif [ ! -f "$ENV_FILE" ] || [ -z "$(env_get "$ENV_FILE" MIRUNE_RELEASE_PROVIDER)" ]; then
  # 成果物の目録（deploy/RELEASE）はそのまま転記する。gitのoriginからの推定は、対話で確認してから書く
  if ! release_source_of_file "$DEPLOY_DIR/RELEASE" && [ "$PROMPT" -eq 1 ] && release_source_of_tree "$DEPLOY_DIR"; then
    ask RELEASE_SOURCE "新しいバージョンをこの取得元（$(release_source_label)）で確認しますか？（yes / no。1日に1回確認し、自動では更新しません）" yes yesno
    if [ "$A_RELEASE_SOURCE" = no ]; then REL_PROVIDER=none REL_REPO='' REL_BASE_URL=''; fi
  fi
fi

# 置き場所の下に足したディスクを、コンテナへ伝える（既定は伝えない）。伝わり方を指定したバインドの元（全録、変換済み、
# バックアップ、録画のバックアップ用）のマウントが、どれも伝えられる（shared／slave）ときだけ書く（composeのコメント）。
# 1つでもprivateならrslaveにするとDockerがコンテナを作れないので、書かない。$1=.env $2=Dockerを動かす側のmountinfo
bind_propagation() {
  for _r in "$A_RING_ROOT" "$A_ARCHIVE_ROOT" "$A_BACKUP_ROOT" "$A_EXPORT_ROOT"; do
    if ! host_mount_propagates "$_r" "$2"; then
      env_drop "$1" MIRUNE_BIND_PROPAGATION
      return 0
    fi
  done
  env_put "$1" MIRUNE_BIND_PROPAGATION rslave '置き場所の下に追加したディスクをコンテナへ伝える（docs/design/installer.md §17.6）'
}

# 置き場所の目印と、Miruneの外の見張り（docs/design/installer.md §17）。$1=鍵を書き足す .env（新しく入れるときは生成した内容、既存はその写し）。
# 目印はルートのディスクと別のファイルシステムの置き場所にだけ置き、置いた種類をMIRUNE_STORAGE_MARKERSに入れる
storage_guard() {
  if [ "$IS_WSL" -eq 1 ]; then
    # Windows（WSL2）：目印と見張りは置かない。伝わり方は、Dockerを動かす側（systemd、pid 1）のマウントで決める
    bind_propagation "$1" /proc/1/mountinfo
    return 0
  fi
  step '録画用のディスクの目印と監視'
  sg_id=$(env_get "$1" MIRUNE_INSTALL_ID)
  [ -n "$sg_id" ] || sg_id=$(random_secret)
  place_storage_markers "$sg_id" "$RUN_UID" "$RUN_GID" "$DRY_RUN" \
    "ring=$A_RING_ROOT" "archive=$A_ARCHIVE_ROOT" "backup=$A_BACKUP_ROOT"
  env_put "$1" MIRUNE_INSTALL_ID "$sg_id" 'インストールの印（置き場所の目印と合わせる。docs/design/installer.md §17.2）'
  env_put "$1" MIRUNE_STORAGE_MARKERS "$STORAGE_MARKERS_SET" '目印を確認する置き場所（ring / archive / backup。空ならどこも確認しない）'
  if [ -z "$STORAGE_MARKERS_SET" ]; then
    say '  目印を配置した置き場所はありません（どれもシステムのディスクの上です）。'
  fi
  bind_propagation "$1" /proc/self/mountinfo
  io_scheduler_advice "$(disk_name_of "$A_RING_ROOT")"
  if [ "$A_STORAGE_WATCH" = yes ]; then
    install_storage_watch "$A_RUN_USER" "$DEPLOY_DIR" "$DRY_RUN" "$A_RING_ROOT" "$A_ARCHIVE_ROOT" "$A_BACKUP_ROOT"
  elif [ "${2-}" != existing ]; then
    say '  録画用のディスクの監視（systemd）は配置しません。'
  fi
}

USE_NVIDIA_NODES=''
if [ "$A_GPU" = nvidia ]; then
  USE_NVIDIA_NODES=$DET_NVIDIA_NODES
  if [ "$IS_WSL" -eq 0 ]; then
    if [ -z "$USE_NVIDIA_NODES" ]; then
      warn 'GPUのデバイス（/dev/nvidia*）が見つかりません。デバイスを明記せずに進めます。このマシンのOSがGPUのデバイスの許可を変更すると（自動更新など）、動作中の変換がGPUを認識できなくなることがあります（自動で復旧します。手順書の「トラブルシューティング」）。ドライバを導入して再起動してから、./install/install.sh --regenerate-composeを実行してください。'
    else
      case "$USE_NVIDIA_NODES" in
        */dev/nvidia-uvm*) ;;
        *) warn '/dev/nvidia-uvmがありません。GPUの計算を一度も使用していないと作成されないことがあります。sudo nvidia-modprobe -u -c=0を実行してから、./install/install.sh --regenerate-composeを実行してください（作成されるまでは、このデバイスは明記されません）。' ;;
      esac
    fi
  fi
fi

USE_DVB=no
USE_NODES=''
# Linux（WSL2でない）では、答えがnoでも全録のコンテナにUSBのデバイスを渡す。渡すかどうかを変えると
# 全録の再作成が1回要るため、常に渡す（docs/design/tuner-pc-decode.md §5.3）
USE_CARD=$A_CARD_READER
if [ "$IS_WSL" -eq 0 ]; then USE_CARD=yes; fi
if [ "$A_LOCAL_TUNERS" = yes ]; then
  USE_DVB=$DET_DVB
  USE_NODES=$DET_NODES
  if [ "$DET_DVB" = no ] && [ -z "$DET_NODES" ]; then
    warn 'このマシンのチューナーを使用する指定ですが、チューナーのデバイスが見つかりません。デバイスを渡さずに進めます（手順書3.5）。'
  fi
fi
if [ "$A_CARD_READER" = yes ] && [ "$DET_CARD" = no ]; then
  warn 'カードリーダーを接続している指定ですが、検出できませんでした。接続してあることを確認してください（手順書3.6）。'
fi

# 置き場の検証
if [ "$IS_WSL" -eq 1 ]; then
  for d in "$A_DATA_DIR" "$A_DB_DIR" "$A_RING_ROOT" "$A_ARCHIVE_ROOT" "$A_BACKUP_ROOT" "$A_WORK_ROOT" "$A_HLS_ROOT"; do
    if on_windows_drive "$d"; then
      die "置き場所（$d）がWindowsのドライブの上です。Windowsのドライブはdistroから読み書きすると遅く、録画とデータベースに使用できません。distroの中か、Windows側のインストーラーで準備した録画用のディスクを指定してください。"
    fi
    if ! hidden=$(mount_visible_to_system "$d"); then
      die "置き場所（$d）のディスク（$hidden）が、Miruneのコンテナを動作させる仕組み（Docker）からは認識できません。distroの /etc/fstab にマウントを記述し、WindowsのPowerShellでwsl --terminate ${WSL_DISTRO_NAME:-mirune}を実行してdistroを再起動してから、もう一度実行してください。"
    fi
  done
  # 録画のバックアップ用の置き場所はdistroの中のフォルダーにし、Windowsのドライブ（外付けのディスクなど）はその下の
  # フォルダーにマウントする（置き場所そのものへのマウントは、コンテナを作ったあとに中へ伝わらない。docs/runbook/export.md）
  if on_windows_drive "$A_EXPORT_ROOT"; then
    die "録画のバックアップ用の置き場所（$A_EXPORT_ROOT）がWindowsのドライブの上です。distroの中のフォルダー（既定は $A_DATA_DIR/export）を指定し、Windowsのドライブは、その下のフォルダーにマウントしてください（手順書 docs/runbook/export.md）。"
  fi
  if ! hidden=$(mount_visible_to_system "$A_EXPORT_ROOT"); then
    die "録画のバックアップ用の置き場所（$A_EXPORT_ROOT）のディスク（$hidden）が、Miruneのコンテナを動作させる仕組み（Docker）からは認識できません。distroの /etc/fstab にマウントを記述し、WindowsのPowerShellでwsl --terminate ${WSL_DISTRO_NAME:-mirune}を実行してdistroを再起動してから、もう一度実行してください。"
  fi
fi
if same_disk_as_db "$A_BACKUP_ROOT"; then
  warn "バックアップの保存先（$A_BACKUP_ROOT）を、データベースの置き場所（$A_DB_DIR）と同じディスクに配置しました（試し用）。ディスクが壊れると、データベースもバックアップも失われます。別のディスクを接続したら、cd $DEPLOY_DIR && ./install/install.sh --reconfigure --set BACKUP_ROOT=パス で保存先を変更してください。"
fi
if [ "$(kind_of_path "$A_RING_ROOT")" = ssd ]; then
  warn "全録の録画先（$A_RING_ROOT）がSSDにあります。録画の書き込みが続くため、SSDの寿命を縮めます。HDDがあれば、そちらをおすすめします。"
fi
work_avail=$(disk_avail_kb "$A_WORK_ROOT")
if [ -n "$work_avail" ] && [ "$work_avail" -lt 20971520 ]; then
  warn "変換の作業領域（$A_WORK_ROOT）の空きが$(human_bytes $((work_avail * 1024))) です。1番組で元の約2.5倍が必要のため、20 GB以上をおすすめします。"
fi

# 前から目印で守っている種類（置き場所が前と同じもの）は、守りから外さない。ディスクが外れているおそれのある置き場所には、
# ディレクトリも作らずに止める（外れたディスクのマウント先の下に、ルートのディスクのディレクトリを作らない）
compute_keep_markers() {
  KEEP_MARKERS=''
  [ -f "$ENV_FILE" ] || return 0
  _prev=$(env_get "$ENV_FILE" MIRUNE_STORAGE_MARKERS)
  [ -n "$_prev" ] || return 0
  _dd=$(env_get "$ENV_FILE" MIRUNE_DATA_DIR)
  _dd=${_dd:-/var/lib/mirune}
  for _k in $(printf '%s' "$_prev" | tr ',' ' '); do
    case "$_k" in
      ring) _old=$(env_get "$ENV_FILE" MIRUNE_RING_ROOT); _old=${_old:-$_dd/ring}; _new=$A_RING_ROOT ;;
      archive) _old=$(env_get "$ENV_FILE" MIRUNE_ARCHIVE_ROOT); _old=${_old:-$_dd/archive}; _new=$A_ARCHIVE_ROOT ;;
      backup) _old=$(env_get "$ENV_FILE" MIRUNE_BACKUP_ROOT); _new=$A_BACKUP_ROOT ;;
      *) continue ;;
    esac
    if [ "$_old" = "$_new" ]; then KEEP_MARKERS="$KEEP_MARKERS $_k"; fi
  done
  KEEP_MARKERS=${KEEP_MARKERS# }
}
KEEP_MARKERS=''
if [ "$IS_WSL" -eq 0 ]; then
  compute_keep_markers
  if unattached=$(unattached_storage "ring=$A_RING_ROOT" "archive=$A_ARCHIVE_ROOT" "backup=$A_BACKUP_ROOT"); then
    # shellcheck disable=SC2086 # 「種類 パス マウント先」を分ける
    set -- $unattached
    die "$(storage_label "$1")（$2）はシステムのディスクの上にあり、/etc/fstab の $3 がマウントされていません。ディスクが外れているため、ルートのディスクに録画を開始しないよう停止します。ディスクを接続して sudo mount $3 を実行してから、もう一度実行してください。"
  fi
fi

case "$A_GPU" in
  nvidia) FLAVOR=nvidia COMPOSE_LIST='compose.yml:compose.local.yml:compose.nvidia.yml' ;;
  intel) FLAVOR=intel COMPOSE_LIST='compose.yml:compose.local.yml:compose.intel.yml' ;;
  amd) FLAVOR=amd COMPOSE_LIST='compose.yml:compose.local.yml:compose.amd.yml' ;;
  *) FLAVOR=cpu COMPOSE_LIST='compose.yml:compose.local.yml' ;;
esac

# --- 設定ファイルの組み立て ---------------------------------------------------

# $1=作業ファイル。既存の .envがあればそれを土台に、決まった値を書く（ほかの項目は残す）
build_env() {
  w=$1
  if [ -f "$ENV_FILE" ]; then cp "$ENV_FILE" "$w"; else : >"$w"; fi
  if [ -z "$(env_get "$w" POSTGRES_PASSWORD)" ]; then
    env_put "$w" POSTGRES_PASSWORD "$(random_secret)" 'データベースのパスワード（インストーラーが作成しました。変更するとデータベースに接続できなくなります）'
  fi
  env_put "$w" MIRUNE_BACKUP_ROOT "$A_BACKUP_ROOT" '設定と番組情報のバックアップの保存先（データベースとは別のディスク）'
  if [ "$A_ALLOW_BACKUP_SAME_DISK" = yes ]; then
    env_put "$w" MIRUNE_ALLOW_BACKUP_SAME_DISK yes '試し用：バックアップをデータベースと同じディスクに配置することを許可する（ディスクが壊れるとバックアップも失われる）'
  else
    env_drop "$w" MIRUNE_ALLOW_BACKUP_SAME_DISK
  fi
  env_put "$w" COMPOSE_FILE "$COMPOSE_LIST" '重ねるcomposeファイル（更新コマンドと、手動で打つdocker composeが同じ重ねになる）'
  cur=$(env_get "$w" COMPOSE_PROFILES)
  if [ "$A_MANAGE_B" = yes ]; then
    case ",$cur," in
      *,managed-b,*) ;;
      *) env_put "$w" COMPOSE_PROFILES "${cur:+$cur,}managed-b" '予約・視聴の受信を起動する（recordingは追加しないこと）' ;;
    esac
    [ -n "$(env_get "$w" MIRAKC_B_URL)" ] || env_put "$w" MIRAKC_B_URL http://mirakc-b:40773
  else
    case ",$cur," in
      *,managed-b,*)
        rest=$(printf '%s' "$cur" | tr ',' '\n' | grep -vx managed-b | paste -s -d, - || true)
        if [ -n "$rest" ]; then env_put "$w" COMPOSE_PROFILES "$rest"; else env_drop "$w" COMPOSE_PROFILES; fi
        ;;
    esac
    if [ "$(env_get "$w" MIRAKC_B_URL)" = http://mirakc-b:40773 ]; then env_drop "$w" MIRAKC_B_URL; fi
  fi
  if [ "$A_ASR" = yes ]; then
    profile_add "$w" asr
    env_put "$w" MIRUNE_ASR_FLAVOR "$(if [ "$A_GPU" = nvidia ]; then echo cuda; else echo cpu; fi)" '音声の文字起こしのイメージの種類（cuda / cpu）'
    env_put "$w" MIRUNE_ASR_URL http://asr:9200 '音声の文字起こしの接続先（workerが音声を送信する。空なら文字起こしを行わない）'
  else
    profile_drop "$w" asr
    env_drop "$w" MIRUNE_ASR_FLAVOR
    env_drop "$w" MIRUNE_ASR_MEMORY
    env_drop "$w" MIRUNE_ASR_CPUS
    if [ "$(env_get "$w" MIRUNE_ASR_URL)" = http://asr:9200 ]; then env_drop "$w" MIRUNE_ASR_URL; fi
  fi
  env_put_opt "$w" MIRUNE_DATA_DIR "$A_DATA_DIR" /var/lib/mirune '設定と作業データの置き場所'
  env_put_opt "$w" MIRUNE_DB_DIR "$A_DB_DIR" "$A_DATA_DIR" 'データベースの置き場所'
  env_put_opt "$w" MIRUNE_RING_ROOT "$A_RING_ROOT" "$A_DATA_DIR/ring" '全録の録画先'
  env_put_opt "$w" MIRUNE_ARCHIVE_ROOT "$A_ARCHIVE_ROOT" "$A_DATA_DIR/archive" '変換済みの番組と、残した番組の保存先'
  env_put_opt "$w" MIRUNE_WORK_ROOT "$A_WORK_ROOT" "$A_DATA_DIR/work" '変換の作業領域'
  env_put_opt "$w" MIRUNE_HLS_ROOT "$A_HLS_ROOT" "$A_DATA_DIR/hls" '再生の一時ファイルの置き場所'
  # 既定と同じでも書く（NASをマウントするときに、利用者が.envで場所を確かめるため。docs/runbook/export.md）
  env_put "$w" MIRUNE_EXPORT_ROOT "$A_EXPORT_ROOT" '録画のバックアップ用の置き場所。NASなどは、この下のフォルダーにマウントする（docs/runbook/export.md）'
  env_put "$w" MIRUNE_WORKER_FLAVOR "$FLAVOR" '変換に使用するGPUに合わせたworkerの種類（cpu / intel / amd / nvidia）'
  if { [ "$FLAVOR" = intel ] || [ "$FLAVOR" = amd ]; } && [ -n "$RENDER_GID" ]; then env_put "$w" MIRUNE_RENDER_GID "$RENDER_GID"; fi
  # レンダーノードが複数あるマシン（内蔵GPUと外付けのGPU）では、変換に使うGPUのノードを書く（docs/design/encoders.md §4.1）。
  # 1つなら書かない（コンテナの既定のまま）
  render_node=''
  case "$FLAVOR" in
    intel) render_node=$INTEL_NODE ;;
    amd) render_node=$AMD_NODE ;;
  esac
  if [ -n "$render_node" ] && [ "$(count_render_nodes)" -gt 1 ]; then
    env_put "$w" MIRUNE_RENDER_NODE "/dev/dri/$render_node" '変換に使用するGPUのレンダーノード（GPUが複数あるマシン）'
  else
    env_drop "$w" MIRUNE_RENDER_NODE
  fi
  env_put "$w" MIRUNE_UID "$RUN_UID" 'workerを動作させるユーザー'
  env_put "$w" MIRUNE_GID "$RUN_GID"
  env_has "$w" MIRUNE_ROLES || env_put "$w" MIRUNE_ROLES coordinator,encoder,streamer
  env_put_opt "$w" MIRUNE_WORKER_NAME "$A_WORKER_NAME" recording-server
  env_put_opt "$w" MIRUNE_HTTP_ADDRESS "$WEB_ADDRESS" 0.0.0.0 '画面の待ち受けのアドレス（127.0.0.1ならこのマシンとtailscale serveからのみ）'
  env_put_opt "$w" MIRUNE_HTTP_PORT "$WEB_PORT" 8730 '画面のポート（tailscale serveの転送先と合わせる）'
  # 検出の結果（準備の確認に使う。docs/design/installer.md §18）。カードリーダー。チューナーは初期設定がISDBScannerで確認する（前のバージョンが書いたMIRUNE_DETECTED_TUNERは外す）
  env_drop "$w" MIRUNE_DETECTED_TUNER
  env_put "$w" MIRUNE_DETECTED_CARD_READER "${DET_CARD:-no}" 'インストーラーがカードリーダーを検出したか（yes / no）'
  # 新しいバージョンの取得元（決まったときのみ書く。トークンは書かない）
  if [ -n "$REL_PROVIDER" ]; then
    env_put "$w" MIRUNE_RELEASE_PROVIDER "$REL_PROVIDER" '新しいバージョンを確認する取得元（github / gitlab / none。docs/design/release-update.md）'
    if [ "$REL_PROVIDER" != none ]; then
      env_put "$w" MIRUNE_RELEASE_REPO "$REL_REPO"
      if [ -n "$REL_BASE_URL" ]; then env_put "$w" MIRUNE_RELEASE_BASE_URL "$REL_BASE_URL"; else env_drop "$w" MIRUNE_RELEASE_BASE_URL; fi
    fi
  fi
  # 受信コマンドの手入力（質問はしない。--set CUSTOM_TUNER_COMMAND=yes で許し、no で取り消す。指定がなければ今の .envのまま）
  case "$(kv_get "$PRESETS" CUSTOM_TUNER_COMMAND)" in
    yes) env_put "$w" MIRUNE_ALLOW_CUSTOM_TUNER_COMMAND yes '受信の設定の手入力を許可する（画面を開いた人が、録画サーバーの中で動作する受信のコマンドを変更できる）' ;;
    no) env_drop "$w" MIRUNE_ALLOW_CUSTOM_TUNER_COMMAND ;;
  esac
  chmod 600 "$w"
}

ENV_KEYS='POSTGRES_PASSWORD MIRUNE_BACKUP_ROOT MIRUNE_ALLOW_BACKUP_SAME_DISK COMPOSE_FILE COMPOSE_PROFILES MIRAKC_B_URL MIRUNE_DATA_DIR MIRUNE_DB_DIR MIRUNE_RING_ROOT MIRUNE_ARCHIVE_ROOT MIRUNE_WORK_ROOT MIRUNE_HLS_ROOT MIRUNE_EXPORT_ROOT MIRUNE_WORKER_FLAVOR MIRUNE_RENDER_GID MIRUNE_RENDER_NODE MIRUNE_UID MIRUNE_GID MIRUNE_ROLES MIRUNE_WORKER_NAME MIRUNE_HTTP_ADDRESS MIRUNE_HTTP_PORT MIRUNE_DETECTED_CARD_READER MIRUNE_ALLOW_CUSTOM_TUNER_COMMAND MIRUNE_ASR_FLAVOR MIRUNE_ASR_URL MIRUNE_RELEASE_PROVIDER MIRUNE_RELEASE_REPO MIRUNE_RELEASE_BASE_URL'

# $1=いまのファイル（なくてもよい） $2=新しい内容のファイル。変わる項目を「キー：いまの値 → 新しい値」で出す（秘密は値を出さない）
env_diff() {
  for k in $ENV_KEYS; do
    old=$(env_get "$1" "$k")
    new=$(env_get "$2" "$k")
    [ "$old" != "$new" ] || continue
    if [ "$k" = POSTGRES_PASSWORD ]; then
      if [ -z "$old" ]; then echo "  $k：作成します（値は表示しません）"; else echo "  $k：変更します（値は表示しません）"; fi
    else
      echo "  $k：${old:-（なし）} → ${new:-（なし）}"
    fi
  done
}

# $1=新しい内容のファイル $2=行き先 $3=モード。内容が違うときだけ書く（違えば成功）
write_if_changed() {
  if [ -f "$2" ] && cmp -s "$1" "$2"; then return 1; fi
  cp "$1" "$2.new" && chmod "$3" "$2.new" && mv "$2.new" "$2"
}

mk_tmp NEW_ENV
mk_tmp NEW_LOCAL
mk_tmp NEW_ANSWERS
mk_tmp NEW_DEVICES
build_env "$NEW_ENV"
render_compose_local >"$NEW_LOCAL"
for k in $ANSWER_KEYS; do
  eval "v=\${A_$k-}"
  printf '%s=%s\n' "$k" "$v"
done >"$NEW_ANSWERS"
render_devices_txt >"$NEW_DEVICES"

ENV_CHANGED=0
if [ ! -f "$ENV_FILE" ] || ! cmp -s "$NEW_ENV" "$ENV_FILE"; then ENV_CHANGED=1; fi
LOCAL_CHANGED=0
if [ ! -f "$LOCAL_FILE" ] || ! cmp -s "$NEW_LOCAL" "$LOCAL_FILE"; then LOCAL_CHANGED=1; fi

if [ -f "$STATE_DIR/devices.txt" ] && ! cmp -s "$NEW_DEVICES" "$STATE_DIR/devices.txt"; then
  say ''
  say '検出したデバイスが、前回と変更されています。'
  diff "$STATE_DIR/devices.txt" "$NEW_DEVICES" | sed 's/^/  /' || true
fi

# LOG_KEEPは、終了時に実行の記録を残すかの印で、flush_log（lib.sh）が読む
# shellcheck disable=SC2034
# 状態の記録（答え、検出の結果、バージョン）を書く。内容が変わったものだけ書き、書いたら実行の記録も残す。
# $1=always（バージョンを書き直す）かkeep（バージョンは、なければ書く）。$2=completeなら完了の印（completed）も書く
write_state() {
  if [ ! -d "$STATE_DIR" ]; then
    mkdir -p "$STATE_DIR"
    chmod 700 "$STATE_DIR"
    LOG_KEEP=1
  fi
  if write_if_changed "$NEW_ANSWERS" "$STATE_DIR/answers.env" 600; then LOG_KEEP=1; fi
  if [ -n "${CREATED_DIRS-}" ]; then
    # 前の実行で作ったものと合わせる（途中で止まって実行し直しても、記録が残る）
    { [ ! -f "$STATE_DIR/created-dirs" ] || cat "$STATE_DIR/created-dirs"; printf '%s\n' $CREATED_DIRS; } | awk 'NF && !seen[$0]++' >"$STATE_DIR/created-dirs.new"
    chmod 600 "$STATE_DIR/created-dirs.new"
    mv "$STATE_DIR/created-dirs.new" "$STATE_DIR/created-dirs"
    CREATED_DIRS=''
    LOG_KEEP=1
  fi
  if write_if_changed "$NEW_DEVICES" "$STATE_DIR/devices.txt" 600; then LOG_KEEP=1; fi
  if [ "$1" = always ] || [ ! -f "$STATE_DIR/version" ]; then
    printf '%s\n' "$APP_VERSION" >"$STATE_DIR/version.new"
    mv "$STATE_DIR/version.new" "$STATE_DIR/version"
    LOG_KEEP=1
  fi
  if [ "${2-}" = complete ] && [ ! -f "$STATE_DIR/completed" ]; then
    printf '%s\n' "$APP_VERSION" >"$STATE_DIR/completed"
    LOG_KEEP=1
  fi
}

# 廃止したLAN越しのカードリーダーの部品（待機のサービス、vhci-hcdの読み込みの設定、接続の設定）を削除する（移行。
# docs/design/tuner-pc-decode.md §5.3）。残っていなければ何もしない。--dry-runでは表示のみ
retire_card_usbip() {
  remove_card_usbip "$A_DATA_DIR" "$DRY_RUN"
}

# 音声の文字起こしの追加・取り外しを、答えに合わせて行う（--reconfigureのみ。--dry-runでは表示のみ）。
# 追加：モデルの置き場を、動作ユーザーの持ち主で作る（Dockerにrootで作らせない）。イメージのビルドと起動は ./update/update.sh
# 取り外し：asrのコンテナを止めて外し、モデルの置き場は、聞いた答え（ASR_REMOVE_MODELS）のときだけ削除する（既定は残す）
apply_asr() {
  _d=$A_DB_DIR/asr-models
  if [ "$A_ASR" = yes ]; then
    if [ "$DRY_RUN" -eq 1 ]; then
      say "  音声の文字起こしのモデルの置き場所（$_d）を、動作ユーザーの所有者で作成します。"
    elif [ ! -d "$_d" ]; then
      _p=$_d
      while [ ! -d "$_p" ] && [ "$_p" != / ]; do
        CREATED_DIRS="${CREATED_DIRS-} $_p"
        _p=$(dirname "$_p")
      done
      run_priv install -d -o "$RUN_UID" -g "$RUN_GID" -m 0755 "$_d" || die "$_d を作成できませんでした。"
      say "  音声の文字起こしのモデルの置き場所（$_d）を作成しました。"
    elif [ "$(stat -c %u "$_d" 2>/dev/null </dev/null || echo "$RUN_UID")" != "$RUN_UID" ]; then
      # rootのDockerが作った置き場だと、動作ユーザーのasrがモデルを書けない
      run_priv chown -R "$RUN_UID:$RUN_GID" "$_d" || die "$_d の所有者を変更できませんでした。"
      say "  音声の文字起こしのモデルの置き場所（$_d）の所有者を動作ユーザーに変更しました。"
    fi
  elif [ "$ASR_WAS" = yes ]; then
    if [ "$DRY_RUN" -eq 1 ]; then
      say '  音声の文字起こしのコンテナを停止して削除します（変換と全録は停止しません）。'
      if [ "$A_ASR_REMOVE_MODELS" = yes ]; then say "  モデルの置き場所（$_d）を削除します。"; fi
      return 0
    fi
    if [ "$HAVE_DOCKER" -eq 1 ]; then
      compose_all rm -sf asr || warn '音声の文字起こしのコンテナを削除できませんでした。docker compose --profile "*" rm -sf asr を実行してください。'
    fi
    if [ "$A_ASR_REMOVE_MODELS" = yes ] && [ -d "$_d" ]; then
      run_priv rm -rf "$_d" || warn "モデルの置き場所（$_d）を削除できませんでした。手動で削除してください。"
      say "  モデルの置き場所（$_d）を削除しました。"
    elif [ -d "$_d" ]; then
      say "  モデルの置き場所（$_d）は残しました。あとで再度追加するときは、再取得しません。"
    fi
  fi
}

# --- --regenerate-compose --------------------------------------------------

# 入れたあとの実行（実行し直し、--reconfigure、--regenerate-compose）：チューナーの一覧の確認のみ。局の検出はしない
check_tuners_installed() {
  if [ "$DRY_RUN" -eq 0 ] && [ "$HAVE_DOCKER" -eq 1 ] && isdb_applicable; then
    step 'このマシンのチューナーの確認'
    isdb_check_tuners
  fi
}

if [ "$REGENERATE" -eq 1 ]; then
  step 'マシンのデバイスの設定（compose.local.yml）の再作成'
  if [ -f "$LOCAL_FILE" ] && [ "$LOCAL_CHANGED" -eq 0 ]; then
    say 'compose.local.ymlは、現在の検出の結果と同じです。何も変更しません。'
  else
    say '再作成するcompose.local.yml：'
    if [ -f "$LOCAL_FILE" ]; then
      diff -u "$LOCAL_FILE" "$NEW_LOCAL" | sed 's/^/  /' || true
    else
      sed 's/^/  /' "$NEW_LOCAL"
    fi
    if [ "$DRY_RUN" -eq 1 ]; then
      say '--dry-runのため、作成しません。'
    else
      write_if_changed "$NEW_LOCAL" "$LOCAL_FILE" 644 || true
      write_state keep
      say 'compose.local.ymlを作成しました。起動はしません。'
    fi
  fi
  # 既存の環境に目印と見張りを入れる（docs/design/installer.md §17.2）。見張りを置くかは、端末で実行したときだけ聞く（ほかは既定のyes）
  if [ "$IS_WSL" -eq 0 ]; then
    PROMPT=0
    if [ "$YES" -eq 0 ] && [ -t 0 ]; then PROMPT=1; fi
    if has_separate_disk_root; then
      ask STORAGE_WATCH '録画用のディスクが外れたときにDiscordで通知し、復帰したらMiruneを起動する監視（systemdのタイマー）を配置しますか？（yes / no）' yes yesno
    else
      A_STORAGE_WATCH=no
    fi
    mk_tmp REG_ENV
    if [ -f "$ENV_FILE" ]; then cp "$ENV_FILE" "$REG_ENV"; fi
    storage_guard "$REG_ENV"
    if [ "$DRY_RUN" -eq 0 ] && write_if_changed "$REG_ENV" "$ENV_FILE" 600; then
      say '  .envに、目印の鍵（MIRUNE_INSTALL_ID、MIRUNE_STORAGE_MARKERS）を記述しました。'
      LOCAL_CHANGED=1
    fi
  fi
  # 廃止したLAN越しのカードリーダーの待機のサービスと設定を削除する（docs/design/tuner-pc-decode.md §5.3。更新のコマンドがこの実行を案内する）
  retire_card_usbip
  if [ "$LOCAL_CHANGED" -eq 1 ] && [ "$DRY_RUN" -eq 0 ]; then
    say '全録（mirakc-a）の定義が変更される場合は、反映のために ./update/update.sh を実行してください。全録の再作成（録画が数十秒から約85秒中断します）の確認が表示されます。'
  fi
  # 入れたあとに接続したチューナーが見えるかを、新しいデバイスの設定で確認する（選局しないので、全録が動作していてもよい）
  check_tuners_installed
  finish
fi

# 作るディレクトリ（親が先。同じパスは1回）
dir_list() {
  printf '%s\n' "$A_DATA_DIR" "$A_DATA_DIR/mirakc-a" "$A_DATA_DIR/mirakc-b" "$A_DATA_DIR/logs" "$A_DB_DIR" "$A_WORK_ROOT" \
    "$A_HLS_ROOT" "$A_RING_ROOT" "$A_ARCHIVE_ROOT" "$A_BACKUP_ROOT" "$A_EXPORT_ROOT" | awk '!seen[$0]++'
  # 文字起こしのモデルの置き場（SSD。DBと同じ側）。動作ユーザーの持ち主で作る（Dockerにrootで作らせない）
  if [ "$A_ASR" = yes ]; then printf '%s\n' "$A_DB_DIR/asr-models"; fi
}

# --- 3. 要約と確認 ------------------------------------------------------------

step 'インストールする内容'
say "  動作ユーザー          $A_RUN_USER（uid $RUN_UID、gid $RUN_GID）"
say "  設定と作業データ      $A_DATA_DIR"
say "  データベース          $A_DB_DIR"
say "  全録の録画            $A_RING_ROOT"
say "  変換済み・残した番組  $A_ARCHIVE_ROOT"
say "  バックアップ          $A_BACKUP_ROOT"
say "  変換の作業領域        $A_WORK_ROOT"
say "  再生の一時ファイル    $A_HLS_ROOT"
say "  録画のバックアップ用  $A_EXPORT_ROOT（NASなどは、この下のフォルダーにマウントします）"
say "  変換に使用するGPU        $A_GPU"
say "  チューナー            $(if [ "$USE_DVB" = yes ] || [ -n "$USE_NODES" ]; then echo 'このマシンのものを使用する'; else echo 'このマシンでは使用しない'; fi)"
card_summary='このマシンにはない'
if [ "$A_CARD_READER" = yes ]; then card_summary='このマシンに接続している'; fi
say "  カードリーダー        $card_summary"
say "  音声の文字起こし      $(if [ "$A_ASR" = yes ]; then echo '追加する（モデルの取得は、起動のあとに開始します）'; else echo '追加しない'; fi)"
say "  予約録画のソフト      $(if [ "$A_MANAGE_B" = yes ]; then echo '準備する（使用するかは初期設定で選択します）'; else echo '準備しない（前に、準備しないで導入した環境です）'; fi)"

if [ "$INSTALLED" -eq 1 ]; then
  say ''
  say 'インストール済みの環境です。録画・データベース・コンテナには触れず、設定ファイルの更新のみを行います。'
  if [ "$RECONFIGURE" -eq 1 ]; then
    say '置き場所を変更しても、ディレクトリの中身は移動しません。移動するときは手順書7.3を確認してください。'
  fi
  if [ "$ENV_CHANGED" -eq 0 ] && [ "$LOCAL_CHANGED" -eq 0 ]; then
    if [ "$DRY_RUN" -eq 0 ]; then write_state keep complete; fi
    retire_card_usbip
    if [ "$RECONFIGURE" -eq 1 ]; then apply_asr; fi
    say ''
    say '設定ファイルは、現在の設定のままで変更されません。インストール済みです。更新は ./update/update.sh で行います。'
    check_tuners_installed
    finish
  fi
  say ''
  if [ "$ENV_CHANGED" -eq 1 ]; then
    say '.envの変更（秘密の値は表示しません）：'
    if [ -f "$ENV_FILE" ]; then env_diff "$ENV_FILE" "$NEW_ENV"; else env_diff /dev/null "$NEW_ENV"; fi
  fi
  if [ "$LOCAL_CHANGED" -eq 1 ]; then
    say 'compose.local.ymlの変更：'
    if [ -f "$LOCAL_FILE" ]; then diff -u "$LOCAL_FILE" "$NEW_LOCAL" | sed 's/^/  /' || true; else sed 's/^/  /' "$NEW_LOCAL"; fi
  fi
  # 全録（mirakc-a）の定義が変わるかは、ファイルの中身ではなく、いまの重ねと新しい重ねのconfig-hashを比べて判定する
  # （Composeが「作り直す」と決める基準と同じ。ファイル名や並びが違っても、解決した中身が同じなら同じ値になる）
  cur_hash=''
  new_hash=''
  if [ "$HAVE_DOCKER" -eq 1 ]; then
    cur_env=''
    if [ -f "$ENV_FILE" ]; then cur_env=$ENV_FILE; fi
    if [ -n "$RUN_FILES" ]; then cur_hash=$(mirakc_a_hash "$cur_env" "$RUN_FILES"); fi
    new_files=$(printf '%s\n' "$COMPOSE_LIST" | tr ':' '\n' | while IFS= read -r f; do
      if [ "$f" = compose.local.yml ]; then printf '%s\n' "$NEW_LOCAL"; else printf '%s\n' "$DEPLOY_DIR/$f"; fi
    done)
    new_hash=$(mirakc_a_hash "$NEW_ENV" "$new_files")
  fi
  say ''
  if [ -z "$cur_hash" ] || [ -z "$new_hash" ]; then
    say '全録（mirakc-a）の定義が変更されるかを判定できませんでした。反映の前に ./update/update.sh --checkで確認してください。'
  elif [ "$cur_hash" = "$new_hash" ]; then
    say '全録（mirakc-a）の定義は変更されません（現在の重ねと新しい重ねのconfig-hashが同じです）。反映しても、録画は中断しません。'
  else
    say '全録（mirakc-a）の定義が変更されます。反映は ./update/update.sh で行ってください。そこで、全録の再作成（録画が数十秒から約85秒中断します）の確認が表示されます。'
  fi
  # 置き場所を変えたときは、新しい置き場所に目印を置き、目印の確かめを合わせる（置かないと、全録が目印を待ち続ける）。
  # 見張りが入っていれば、新しい置き場所のマウントを待つ部品も合わせる
  roots_changed=0
  for k in MIRUNE_RING_ROOT MIRUNE_ARCHIVE_ROOT MIRUNE_BACKUP_ROOT; do
    if [ "$(env_get "$ENV_FILE" "$k")" != "$(env_get "$NEW_ENV" "$k")" ]; then roots_changed=1; fi
  done
  # 録画のバックアップ用の置き場所は、前の .envに書いていなければcomposeの既定（データの置き場所の下）と比べる。
  # 書き足しただけで場所が同じなら、伝わり方を確かめ直さない
  _old_data=$(env_or_default "$ENV_FILE" MIRUNE_DATA_DIR /var/lib/mirune)
  if [ "$(env_or_default "$ENV_FILE" MIRUNE_EXPORT_ROOT "$_old_data/export")" != "$A_EXPORT_ROOT" ]; then roots_changed=1; fi
  if [ "$RECONFIGURE" -eq 1 ] && [ "$roots_changed" -eq 1 ] && [ "$IS_WSL" -eq 0 ]; then
    A_STORAGE_WATCH=no
    if [ -f "$(fs_path /etc/systemd/system/mirune-storage-watch.service)" ]; then A_STORAGE_WATCH=yes; fi
    if [ "$DRY_RUN" -eq 1 ]; then
      storage_guard "$NEW_ENV" existing
    fi
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    retire_card_usbip
    if [ "$RECONFIGURE" -eq 1 ]; then apply_asr; fi
    say ''
    say '--dry-runのため、何も変更しません。'
    finish
  fi
  if [ "$YES" -eq 0 ]; then confirm_or_die '設定ファイルを変更してよいですか？' '変更せずに終了します。'; fi
  if [ "$RECONFIGURE" -eq 1 ] && [ "$roots_changed" -eq 1 ] && [ "$IS_WSL" -eq 0 ]; then
    storage_guard "$NEW_ENV" existing
  fi
  retire_card_usbip
  if [ "$RECONFIGURE" -eq 1 ]; then apply_asr; fi
  write_state keep complete
  # 書き換える前の .envを1世代だけ残す（戻せるように。所有者のみ読み書き）
  if [ "$ENV_CHANGED" -eq 1 ] && [ -f "$ENV_FILE" ]; then
    cp "$ENV_FILE" "$STATE_DIR/env.backup"
    chmod 600 "$STATE_DIR/env.backup"
    say "  変更する前の .envを $STATE_DIR/env.backup に残しました。"
  fi
  write_if_changed "$NEW_ENV" "$ENV_FILE" 600 || true
  write_if_changed "$NEW_LOCAL" "$LOCAL_FILE" 644 || true
  say ''
  say '設定ファイルを更新しました。コンテナは再起動していません。反映は ./update/update.sh で行います。'
  if [ "$A_ASR" = yes ] && [ "$ASR_WAS" = no ]; then
    say '音声の文字起こしは、./update/update.sh がイメージを作成して起動します（約5GBを取得するため、時間がかかります）。モデルの取得は起動のあとに進行し、設定の「音声の文字起こし」で表示できます。'
  fi
  check_tuners_installed
  finish
fi

# 新しい環境のインストール

# すでにある置き場に、動作ユーザーが書き込めるか。書き込めないと、初期設定で録画先などを作るときに失敗する
# （ディスクのマウント先をそのまま置き場にすると、持ち主がrootのことが多い）。システムのディレクトリは持ち主を変えずに止める
CHOWN_DIRS=''
# shellcheck disable=SC2046
for d in $(dir_list); do
  [ -d "$d" ] || continue
  if dir_writable_by "$d" "$RUN_UID" "$RUN_GID" "$A_RUN_USER"; then continue; fi
  if is_protected "$d"; then
    die "$d には、Miruneの動作ユーザー（$A_RUN_USER）が書き込めません。システムのディレクトリのため、所有者は変更しません。下にMirune用のディレクトリ（例：$d/mirune）を作成する指定にしてください。"
  fi
  CHOWN_DIRS="$CHOWN_DIRS $d"
done
if [ -n "$CHOWN_DIRS" ]; then
  say ''
  say "次の置き場所はすでにありますが、Miruneの動作ユーザー（$A_RUN_USER）が書き込めません。このままでは、初期設定で録画先などを作成するときに失敗します。"
  for d in $CHOWN_DIRS; do
    say "  $d（所有者：uid $(stat -c %u "$d" 2>/dev/null </dev/null || echo 不明)）"
  done
  if [ "$DRY_RUN" -eq 1 ]; then
    say '置き場所の所有者を動作ユーザーに変更するかを確認します（置き場所のディレクトリのみ。中のファイルの所有者は変更しません）。'
  else
    ask FIX_DIR_OWNER "これらの置き場所の所有者を${A_RUN_USER}にしますか？（置き場所のディレクトリのみ。中のファイルの所有者は変更しません。yes / no）" yes yesno
    if [ "$A_FIX_DIR_OWNER" = no ]; then
      FINISHED=1
      die "所有者を変更せずに終了します。手動で修正するときは、sudo chown $RUN_UID:$RUN_GID${CHOWN_DIRS} を実行してから、もう一度実行してください。"
    fi
  fi
fi

if [ "$DRY_RUN" -eq 1 ]; then
  step '実行する内容（--dry-runのため、何も変更しません）'
  say '作成するディレクトリ（管理者の権限で作成します）：'
  dir_list | while IFS= read -r d; do
    if [ -d "$d" ]; then say "  $d（すでにあります）"; else say "  $d"; fi
  done
  say '作成するファイル：'
  say "  $ENV_FILE（所有者のみ読み書き。データベースのパスワードを自動で作成します）"
  env_diff /dev/null "$NEW_ENV" | sed 's/^/  /'
  say "  $LOCAL_FILE"
  sed 's/^/    /' "$NEW_LOCAL"
  say "  $STATE_DIR/（回答、検出の結果、実行の記録、バージョン）"
  say '実行するコマンド：'
  say '  docker compose build / docker compose --profile "*" build mirakc-a'
  if isdb_applicable; then
    say '  docker compose --profile "*" run --rm --no-deps -T --entrypoint sh mirakc-a /usr/local/lib/mirune/scan.sh list（チューナーの一覧。選局しません）'
    if [ "$A_SCAN_CHANNELS" = yes ]; then
      say '  docker compose --profile "*" run --rm --no-deps -T --entrypoint sh mirakc-a /usr/local/lib/mirune/scan.sh scan（受信できる局の検出。約6分。結果は状態ディレクトリに残し、自動では登録しません）'
    fi
  fi
  say '  docker compose up -d --wait --no-deps postgres redis'
  say '  docker compose run --rm --no-deps db-migrate'
  say '  docker compose up -d --wait --wait-timeout 300 --no-deps web worker'
  if [ "$A_ASR" = yes ]; then say '  docker compose up -d --no-deps asr'; fi
  if [ "$A_MANAGE_B" = yes ]; then say '  docker compose up -d --no-deps mirakc-b'; fi
  say '  docker compose --profile "*" up -d --no-deps mirakc-a'
  if [ "$A_TAILSCALE_SERVE" = yes ]; then
    if [ "$TS_STATE" != Running ]; then say '  sudo tailscale up（Tailscaleにログインしていないときのみ。画面に表示されるアドレスをブラウザで開きます）'; fi
    say "  sudo tailscale serve --bg --https=443 http://127.0.0.1:$WEB_PORT"
  fi
  storage_guard "$NEW_ENV"
  retire_card_usbip
  finish
fi

if [ "$YES" -eq 0 ]; then
  say ''
  confirm_or_die 'この内容でインストールを開始しますか？ビルドには、回線とCPUによって10〜30分ほどかかります。' 'インストールを開始せずに終了します。'
fi

# --- 4. GPUの動作確認 ----------------------------------------------------------

if [ "$A_GPU" = nvidia ] && [ "$A_GPU_SMOKE_TEST" = yes ]; then
  step 'GPUの動作確認（コンテナからGPUを認識できるか）'
  if docker run --rm --gpus all ubuntu:24.04 nvidia-smi -L </dev/null; then
    pass 'コンテナからGPUを認識できます'
  else
    die 'コンテナからGPUを認識できません。NVIDIA Container Toolkitの設定を確認してください（手順書3.4）。'
  fi
fi

# --- 5. ディレクトリの作成 ------------------------------------------------------

# Tailscaleにログインする。tailscale upを動かし、出力に出るログインのアドレスをそのまま表示する（qrencodeがあればQRコードも添える）。
# BackendStateがRunningになるまで待つ。待つ上限は 間隔（INSTALL_TAILSCALE_POLL、既定2秒）× 回数（INSTALL_TAILSCALE_TRIES、既定300回）＝10分。
# ログインできれば0、時間切れ・失敗は1（インストールは失敗にしない）
tailscale_login() {
  tl_poll=${INSTALL_TAILSCALE_POLL:-2}
  tl_tries=${INSTALL_TAILSCALE_TRIES:-300}
  tl_out=$(mktemp "${TMPDIR:-/tmp}/mirune-tailscale-up.XXXXXX") || return 1
  # tailscale up自身にも上限を付ける（sudoの下のプロセスは、一般ユーザーからは止められないため）
  tl_limit="$((tl_poll * tl_tries + 60))s"
  if [ "$(id -u)" -eq 0 ]; then
    say "  実行：tailscale up --timeout=$tl_limit"
    tailscale up "--timeout=$tl_limit" >"$tl_out" 2>&1 </dev/null &
  else
    say "  実行：sudo tailscale up --timeout=$tl_limit"
    # 出力のファイルは、実行したユーザーが読むもの（sudoの下で書かなくてよい）
    # shellcheck disable=SC2024
    sudo tailscale up "--timeout=$tl_limit" >"$tl_out" 2>&1 </dev/null &
  fi
  tl_pid=$!
  tl_shown=0
  tl_i=0
  tl_ok=1
  while :; do
    if [ "$tl_shown" -eq 0 ]; then
      tl_url=$(grep -o 'https://[^[:space:]]*' "$tl_out" 2>/dev/null | head -n 1 || true)
      if [ -n "$tl_url" ]; then
        tl_shown=1
        say ''
        say 'Tailscaleにログインします。ブラウザで次のアドレスを開き、画面の案内に従ってログインしてください。'
        say "  $tl_url"
        if command -v qrencode >/dev/null 2>&1; then
          say 'スマホで開くときは、次のQRコードを読み取ってください。'
          qrencode -t ANSIUTF8 "$tl_url" 2>/dev/null </dev/null || true
        fi
        say 'ログインの完了待ちです…'
      fi
    fi
    if tailscale_running; then
      tl_ok=0
      break
    fi
    if ! kill -0 "$tl_pid" 2>/dev/null; then
      # tailscale upが先に終わった。接続が済んでいなければ失敗（出力を見せる）
      if tailscale_running; then
        tl_ok=0
      elif [ "$tl_shown" -eq 0 ] && [ -s "$tl_out" ]; then
        sed 's/^/  /' "$tl_out"
      fi
      break
    fi
    tl_i=$((tl_i + 1))
    if [ "$tl_i" -ge "$tl_tries" ]; then
      kill "$tl_pid" 2>/dev/null || true
      break
    fi
    sleep "$tl_poll"
  done
  rm -f "$tl_out"
  return "$tl_ok"
}

step 'ディレクトリの作成（管理者の権限が必要です）'
CREATED_DIRS=''
# 置き場のパスは空白を含まない（valid_path）
# shellcheck disable=SC2046
for d in $(dir_list); do
  if [ -d "$d" ]; then
    case " $CHOWN_DIRS " in
      *" $d "*)
        run_priv chown "$RUN_UID:$RUN_GID" "$d" || die "$d の所有者を変更できませんでした。"
        say "  $d の所有者を${A_RUN_USER}にしました。"
        ;;
      *) say "  $d はすでにあります。" ;;
    esac
    continue
  fi
  # 作る親のディレクトリも記録する（アンインストールで、空なら消すため）
  _p=$d
  while [ ! -d "$_p" ] && [ "$_p" != / ]; do
    CREATED_DIRS="$CREATED_DIRS $_p"
    _p=$(dirname "$_p")
  done
  run_priv install -d -o "$RUN_UID" -g "$RUN_GID" -m 0755 "$d" || die "$d を作成できませんでした。"
done

# --- 5b. 置き場所の目印と、Miruneの外の見張り（docs/design/installer.md §17） ----------------------------
storage_guard "$NEW_ENV"
ensure_resource_limits "$NEW_ENV"
retire_card_usbip

# --- 6. 設定ファイルの生成 ------------------------------------------------------

step '設定ファイルの生成'
write_state always
write_if_changed "$NEW_ENV" "$ENV_FILE" 600 || true
write_if_changed "$NEW_LOCAL" "$LOCAL_FILE" 644 || true
say "  $ENV_FILE（所有者のみ読み書き。データベースのパスワードを自動で作成しました。値は表示しません）"
say "  $LOCAL_FILE"
say "  $STATE_DIR/"

# --- 7. ビルド ------------------------------------------------------------------

if [ "$SKIP_BUILD" -eq 1 ]; then
  step 'ビルド（--skip-buildのためスキップします）'
else
  step 'ビルド（10〜30分ほどかかります）'
  build_or_pull_images
fi

# --- 7.5 このマシンのチューナーの確認と局の検出 ---------------------------------

# ISDBScannerをmirakcのイメージの中で流す。ビルドのあと、起動の前なので、チューナーは空いている。
# チューナーなし、0局、失敗、時間切れ（15分）では止めず、案内を出して進む。進みは端末に流す
if isdb_applicable; then
  step 'このマシンのチューナーの確認'
  isdb_check_tuners
  if [ -n "$ISDB_TUNERS" ] && [ "$A_SCAN_CHANNELS" = yes ]; then
    step '受信できる局の検出（約6分。上限は15分）'
    say '検出の進みを表示します。'
    isdb_run scan || true
    case "$(isdb_result_get status)" in
      done)
        say "受信できる局を検出しました（地デジ$(isdb_result_get gr)局、BS$(isdb_result_get bs)局、CS$(isdb_result_get cs)局）。ブラウザの初期設定で、この結果を使用することができます。"
        if [ "$(isdb_result_get gr)" = 0 ] && [ "$(isdb_result_get bs)" = 0 ] && [ "$(isdb_result_get cs)" = 0 ]; then
          warn '局が見つかりませんでした。アンテナ線の接続を確認してから、ブラウザの初期設定で再度検出してください。'
        fi
        ;;
      timeout) warn '検出に時間がかかりすぎたため、中止しました。アンテナ線の接続を確認してから、ブラウザの初期設定で再度検出してください。' ;;
      *) warn '局を検出できませんでした。アンテナ線の接続を確認してから、ブラウザの初期設定で再度検出してください。' ;;
    esac
  fi
fi

# --- 8. 起動 --------------------------------------------------------------------

step '起動'
say 'データベースとキューを起動します。'
compose up -d --wait --no-deps postgres redis
say 'データベースの準備（マイグレーションと初期値）をします。'
compose run --rm --no-deps db-migrate
say '画面と変換の仕組みを起動します（web worker）。'
compose up -d --wait --wait-timeout 300 --no-deps web worker
if [ "$A_ASR" = yes ]; then
  # モデルは、asrが起動したときに自分で取得する（帯域は絞ってある。進みは設定の「音声の文字起こし」に出る）。待たずに進む
  say '音声の文字起こしを起動します（asr。モデルの取得は、このあとバックグラウンドで進行します）。'
  compose up -d --no-deps asr
fi
if [ "$A_MANAGE_B" = yes ]; then
  # 予約・視聴用（mirakc-b）も、設定がない間は待つだけで、ヘルスチェックに通らない（初期設定のあとに通る）ので、--waitは付けない。
  # 付けると、初期設定の前のインストールがここで止まる
  say '予約録画のソフトを起動します（mirakc-b。初期設定が完了するまでは待機するのみで、状態は「unhealthy」と表示されます）。'
  compose up -d --no-deps mirakc-b
fi
# 全録は、設定がない間は待つだけで、ヘルスチェックに通らない（初期設定のあとに通る）ので、--waitは付けない
say '全録の仕組みを起動します（初期設定が完了するまでは待機するのみで、状態は「unhealthy」と表示されます）。'
compose_all up -d --no-deps mirakc-a
if record_baseline; then
  say '更新コマンドの基準を記録しました。'
else
  warn '更新コマンドの基準を記録できませんでした。最初の更新で「基準がないため判定できない」と表示されます（./update/update.sh --baselineで記録できます）。'
fi

# --- 9. 動作確認 ----------------------------------------------------------------

step '動作確認'
EXPECT='postgres redis web worker mirakc-a'
if [ "$A_MANAGE_B" = yes ]; then EXPECT="$EXPECT mirakc-b"; fi
if [ "$A_ASR" = yes ]; then EXPECT="$EXPECT asr"; fi
PS=$(compose_all ps --format '{{.Service}} {{.State}} {{.Health}}' 2>/dev/null || true)
for svc in $EXPECT; do
  line=$(printf '%s\n' "$PS" | awk -v s="$svc" '$1 == s { print; exit }')
  state=$(printf '%s' "$line" | awk '{ print $2 }')
  health=$(printf '%s' "$line" | awk '{ print $3 }')
  if [ "$state" != running ]; then
    fail "${svc}が動作していません（状態：${state:-なし}）。" "docker compose logs ${svc}で原因を確認してください。"
  elif [ "$health" = unhealthy ] && [ "$svc" != mirakc-a ] && [ "$svc" != mirakc-b ] && [ "$svc" != asr ]; then
    fail "${svc}の状態がunhealthyです。" "docker compose logs ${svc}で原因を確認してください。"
  else
    pass "${svc}は動作しています"
  fi
done

waited=0
limit=${INSTALL_HEALTH_WAIT:-120}
web_ok=0
while :; do
  if curl -fsS --max-time 5 "http://127.0.0.1:$WEB_PORT/api/health" >/dev/null 2>&1 </dev/null; then
    web_ok=1
    break
  fi
  [ "$waited" -lt "$limit" ] || break
  sleep 3
  waited=$((waited + 3))
done
if [ "$web_ok" -eq 1 ]; then
  pass '画面が応答しています'
else
  fail "画面（http://127.0.0.1:$WEB_PORT）が応答しません。" 'docker compose logs webで原因を確認してください。'
fi

if [ -f "$A_DATA_DIR/mirakc-a/layout.tsv" ]; then
  # チューナー別のmirakcの形：チューナー別のmirakcごとのポートを確かめる（ホストには出していないので、コンテナの中から）
  a_down=''
  while IFS="$(printf '\t')" read -r a_name a_port _a_rest; do
    [ -n "$a_name" ] || continue
    case "$a_port" in '' | *[!0-9]*) continue ;; esac
    compose_all exec -T mirakc-a curl -fsS --max-time 5 "http://127.0.0.1:$a_port/api/version" >/dev/null 2>&1 ||
      a_down="$a_down $a_port"
  done <"$A_DATA_DIR/mirakc-a/layout.tsv"
  if [ -z "$a_down" ]; then
    pass '全録の仕組みが応答しています'
  else
    fail "全録の仕組み（ポート${a_down# }）が応答しません。" 'docker compose --profile "*" logs mirakc-aで原因を確認してください。'
  fi
elif [ -f "$A_DATA_DIR/mirakc-a/current/config.yml" ]; then
  if compose_all exec -T mirakc-a curl -fsS --max-time 5 http://127.0.0.1:40772/api/version >/dev/null 2>&1; then
    pass '全録の仕組みが応答しています'
  else
    fail '全録の仕組み（ポート40772）が応答しません。' 'docker compose --profile "*" logs mirakc-aで原因を確認してください。'
  fi
fi


if [ "$A_GPU" = nvidia ]; then
  if compose exec -T worker nvidia-smi -L >/dev/null 2>&1; then
    pass '変換の仕組みからGPUを認識できます'
  else
    warn '変換の仕組みからGPUを認識できません。全録は動作しますが、変換ができません（手順書3.4、8）。'
  fi
fi
# IntelとAMDのGPUは、VA-APIで見えるかを確かめる（vainfoはイメージに入れてある。QSVEncC・VCEEncCによる確認は行わない）
if [ "$A_GPU" = intel ] || [ "$A_GPU" = amd ]; then
  if compose exec -T worker vainfo >/dev/null 2>&1; then
    pass '変換の仕組みからGPUを認識できます'
  else
    warn '変換の仕組みからGPUを認識できません。全録は動作しますが、GPUでの変換ができません（手順書3.4、8）。'
  fi
fi
if [ "$USE_CARD" = yes ]; then
  if compose_all exec -T mirakc-a test -d /dev/bus/usb >/dev/null 2>&1; then
    pass '全録の仕組みからUSBのデバイスを認識できます'
  else
    warn '全録の仕組みからUSBのデバイスを認識できません。B-CASカードの読み取りに失敗すると復号できません（手順書8）。'
  fi
fi

if [ "$FAIL_COUNT" -gt 0 ]; then
  say ''
  say "動作確認で${FAIL_COUNT}件の問題がありました。上の「要対応」を修正してください。"
  exit 1
fi

# 動作確認まで通ったので、インストールが完了した印を残す（印がなければ、再実行は続きから進める）
write_state keep complete

# --- 10. 案内 -------------------------------------------------------------------

step 'ブラウザで開く'
LAN_IP=$(lan_address || true)
if [ "$WEB_ADDRESS" = 127.0.0.1 ]; then
  say "Miruneは、このマシンの http://127.0.0.1:${WEB_PORT}/ でのみ待ち受けています。ほかの端末から開くには、このマシンでtailscale serveを設定してください（手順書6）。"
elif [ "$IS_WSL" -eq 1 ]; then
  say "このPCのブラウザで http://localhost:${WEB_PORT}/ を開くと、初期設定が始まります。"
  say 'LANのほかの端末から開く設定は、Windows（WSL2）では手動で行います（手順書 docs/runbook/install-windows.md）。'
else
  say "LANのPC・スマホのブラウザで http://${LAN_IP:-<このマシンのアドレス>}:${WEB_PORT}/ を開くと、初期設定が始まります。"
fi
say 'ログインはありません。設定の変更とユーザーの管理は、管理者のみが行います。アクセスできるのはLANとTailscaleからのみです。自分のドメインやリバースプロキシでの公開には対応していません（手順書6）。'
if [ "$IS_WSL" -eq 1 ]; then
  say 'Tailscaleを使用するときは、Windows側で tailscale serve を設定します。Windows側のインストーラーから実行したときは、このあとインストーラーが設定します。手動で設定するときは、管理者のPowerShellで次を実行してください。'
  say "  tailscale serve --bg --https=443 http://127.0.0.1:$WEB_PORT"
elif [ -n "$TS_CMD" ] && [ "$A_TAILSCALE_SERVE" = yes ]; then
  serve_ok=1
  if ! tailscale_running; then
    say 'Tailscaleにログインしていないため、先にログインします。'
    if tailscale_login; then
      pass 'Tailscaleにログインしました'
      TS_NAME=$(tailscale_dnsname || true)
    else
      warn 'Tailscaleのログインが完了しなかったため、tailscale serveの設定はスキップします。ログインしたあと、次を実行してください。'
      say '  sudo tailscale up'
      say "  sudo tailscale serve --bg --https=443 http://127.0.0.1:$WEB_PORT"
      serve_ok=0
    fi
  fi
  if [ "$serve_ok" -eq 1 ] && ! tailscale_https_ready; then
    warn 'TailscaleのHTTPS証明書が有効になっていないため、tailscale serveの設定はスキップします。Tailscaleの管理画面（https://login.tailscale.com/admin/dns）で、MagicDNSとHTTPS証明書を有効にしてください（手順書3.7）。有効にしたあと、次を実行してください。'
    say "  sudo tailscale serve --bg --https=443 http://127.0.0.1:$WEB_PORT"
    serve_ok=0
  fi
  if [ "$serve_ok" -eq 1 ]; then
    served=$(tailscale serve status 2>/dev/null </dev/null || true)
    case "$served" in
      *"127.0.0.1:$WEB_PORT"*) say 'tailscale serveは、すでに設定されています。' ;;
      *)
        say 'Tailscaleに接続したPCやスマホからHTTPSでアクセスできるよう、次を実行します。'
        if run_priv tailscale serve --bg --https=443 "http://127.0.0.1:$WEB_PORT"; then
          tailscale serve status 2>/dev/null </dev/null | sed 's/^/  /' || true
        else
          warn 'tailscale serveを設定できませんでした。Tailscaleの管理画面でMagicDNSとHTTPS証明書が有効か確認してください（手順書3.7、8）。'
          serve_ok=0
        fi
        ;;
    esac
    if [ "$serve_ok" -eq 1 ] && [ -n "$TS_NAME" ]; then
      say "Tailscaleに接続した端末からは https://$TS_NAME/ でアクセスできます（HTTPSのため、PWAとしてインストールできます）。"
    fi
  fi
elif [ -n "$TS_CMD" ]; then
  say 'Tailscaleに接続したPCやスマホからHTTPSで開くには、次を実行してください（PWAとしてインストールするにはHTTPSが必要です）。'
  if [ "$TS_STATE" != Running ]; then say '  sudo tailscale up'; fi
  say "  sudo tailscale serve --bg --https=443 http://127.0.0.1:$WEB_PORT"
else
  say 'HTTPSで開きたいときは、Tailscaleを導入して tailscale serve を設定できます（手順書3.7）。'
fi

say '作成したもの：'
say "  $ENV_FILE、$LOCAL_FILE、$STATE_DIR/"
say '  データのディレクトリ（設定と作業データ、データベース、録画、変換済み、バックアップ）'
say '  コンテナ（docker compose psで確認できます）'
say 'これからすること：'
say '  1. ブラウザで初期設定を進めます。'
say "  2. 更新は、更新先のバージョンのタグを取得したあと（cd $(dirname "$DEPLOY_DIR") && git fetch --tags && git checkout <タグ>）、cd $DEPLOY_DIR && ./update/update.sh で行います（手順書7.1）。"
say "  3. 作成したものの一覧は cd $DEPLOY_DIR && ./install/install.sh --footprint で確認できます。"
if [ -n "$DET_TUNER_VM" ] && [ "$A_LOCAL_TUNERS" = no ]; then
  say '  4. USB接続のチューナーは、仮想化のホスト（Proxmoxのホストで ./deploy/install/install.sh --tuner-pc）で受信できるようにしてから、Miruneの画面の「マシンとチューナー」で、ホストのアドレス（http://<ホストのアドレス>:40772）を追加します（手順書3.5）。'
fi

finish
