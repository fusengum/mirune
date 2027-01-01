#!/bin/sh
# Miruneのアンインストーラー。録画サーバー（Linux、またはWindowsのWSL2のdistroの中）で実行する。
#   ./deploy/install/uninstall.sh            # 削除するものを確かめながら、Miruneをアンインストールする
#   ./deploy/install/uninstall.sh --dry-run  # 削除するものの一覧だけを表示する（何も変更しない）
# 初期化（./reset/reset.sh。設定ウィザードからやり直す）とは別物で、Miruneの環境を完全に削除する。
# 必ず削除するもの：Miruneのコンテナ・名前つきボリューム・イメージ、データベース、設定と作業データ、
#   設定ファイル（.env、compose.local.yml、.install-state、.update-state）、このマシンのtailscale serveの設定、
#   録画用のディスクの見張り（systemdの部品）と、置き場所の目印（.mirune-storage）。
# 項目ごとに確かめてから削除するもの：全録の録画、変換済み・残した番組、バックアップ、Dockerのビルドの一時データ、
#   GPUの確認に取得したイメージ、Docker Engine、NVIDIA Container Toolkit、インストーラーが /etc/fstab に足した行、リポジトリ。
# 設計は docs/design/installer.md §13、手順書は docs/runbook/install.md の9。

set -eu
umask 077

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
DEPLOY_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
REPO_DIR=$(cd "$DEPLOY_DIR/.." && pwd)

# shellcheck source=../update/lib.sh
. "$DEPLOY_DIR/update/lib.sh"
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"
# shellcheck source=../lib/disks.sh
. "$DEPLOY_DIR/lib/disks.sh"

ENV_FILE=$DEPLOY_DIR/.env
STATE_DIR=${INSTALL_STATE_DIR:-$DEPLOY_DIR/.install-state}
UPDATE_STATE=${UPDATE_STATE_DIR:-$DEPLOY_DIR/.update-state}

# dockerグループに入っているが、ログインし直す前なら、グループを付けて実行し直す（Dockerに接続できないまま進めない）
_orig_args=''
for _a in "$@"; do _orig_args="$_orig_args $(sq "$_a")"; done
reexec_in_docker_group "$SCRIPT_DIR/uninstall.sh" "$_orig_args"

DRY_RUN=0
YES=0
WITH=''
OPTIONAL_KEYS='recordings archive backup build-cache smoke-image docker nvidia-toolkit fstab repository'

usage() {
  cat <<'USAGE'
使用方法：./deploy/install/uninstall.sh [オプション]

  Miruneを、このマシンから完全にアンインストールします。取り消しできません。
  初期設定のみを再実行するなら、初期化（./deploy/reset/reset.sh）を使用してください。

  必ず削除するもの：Miruneのコンテナ・ボリューム・イメージ、データベース、設定と作業データ、
    設定ファイル（deploy/.env、compose.local.yml、.install-state、.update-state）、tailscale serveの設定
  確認してから削除するもの（--withで選択します。対話のときは1つずつ確認します）：
    recordings      全録の録画
    archive         変換済みの番組と、残した番組
    backup          設定と番組情報のバックアップ
    build-cache     Dockerのビルドの一時データ（ほかのプロジェクトの分も削除されます）
    smoke-image     GPUの確認に取得したイメージ（ubuntu:24.04）
    docker          Docker EngineとCompose（ほかのコンテナとイメージもすべて削除されます）
    nvidia-toolkit  NVIDIA Container Toolkit
    fstab           インストーラーが /etc/fstab に追加した、録画用のディスクの行（ディスクの中身は削除しません）
    repository      このリポジトリ（取得したMiruneのファイル）
    all             上のすべて

オプション：
  --dry-run       削除するものの一覧を表示して終了します（何も変更しません）
  --yes           確認せずに進めます（確認してから削除するものは、--withで指定したもののみ削除します）
  --with項目     確認してから削除するもののうち、削除するものをカンマ区切りで指定します（例：recordings,archive）
  -h, --help      この説明を表示します

終了コード：0=完了、1=停止した、2=完了したが、削除できなかったものがある
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --yes | -y) YES=1; shift ;;
    --with)
      [ "$#" -ge 2 ] || { echo 'エラー：--withには項目が必要です。' >&2; exit 1; }
      WITH="$WITH,$2"
      shift 2
      ;;
    -h | --help) usage; exit 0 ;;
    *) echo "エラー：知らないオプションです：$1" >&2; usage >&2; exit 1 ;;
  esac
done

# --withの項目を確かめる
WITH_LIST=''
for k in $(printf '%s' "$WITH" | tr ',' ' '); do
  case "$k" in
    all) WITH_LIST=$OPTIONAL_KEYS ;;
    *)
      case " $OPTIONAL_KEYS " in
        *" $k "*) WITH_LIST="$WITH_LIST $k" ;;
        *) die "知らない項目です：$k（指定できる項目：$OPTIONAL_KEYS all）" ;;
      esac
      ;;
  esac
done

trap 'exit 130' INT TERM HUP

with_has() {
  case " $WITH_LIST " in *" $1 "*) return 0 ;; esac
  return 1
}

run_priv() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  else
    sudo "$@"
  fi
}

compose_all() { docker compose --profile '*' "$@" </dev/null; }

IS_WSL=0
if is_wsl2; then IS_WSL=1; fi

# --- 置き場（.envの値。なければdocker composeの既定） -------------------------

env_or() {
  v=$(env_get "$ENV_FILE" "$1")
  printf '%s' "${v:-$2}"
}
DATA_DIR=$(env_or MIRUNE_DATA_DIR /var/lib/mirune)
DB_DIR=$(env_or MIRUNE_DB_DIR "$DATA_DIR")
RING_ROOT=$(env_or MIRUNE_RING_ROOT "$DATA_DIR/ring")
ARCHIVE_ROOT=$(env_or MIRUNE_ARCHIVE_ROOT "$DATA_DIR/archive")
BACKUP_ROOT=$(env_or MIRUNE_BACKUP_ROOT "$DATA_DIR/backup")
WORK_ROOT=$(env_or MIRUNE_WORK_ROOT "$DATA_DIR/work")
HLS_ROOT=$(env_or MIRUNE_HLS_ROOT "$DATA_DIR/hls")
# 録画のバックアップ用の置き場所。下のフォルダーにNASなどがマウントされているので、中は何も削除しない（docs/design/export.md）
EXPORT_ROOT=$(env_or MIRUNE_EXPORT_ROOT "$DATA_DIR/export")
WEB_PORT=$(env_or MIRUNE_HTTP_PORT 8730)
# 前のバージョンの項目（127.0.0.1のポート）。tailscale serveの行き先として残っているものも外す
OLD_WEB_PORT=$(env_get "$ENV_FILE" MIRUNE_WEB_PORT)

# 削除してはいけない場所（置き場の指定の誤りで、システムのディレクトリを削除しないように）
# is_protectedはlib.sh

# --- 何があるか -----------------------------------------------------------------

HAVE_DOCKER=0
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 </dev/null; then HAVE_DOCKER=1; fi

# Dockerが入っているのに接続できない（デーモンが止まっている、権限がない）と、コンテナを確かめられない。
# 本番では、コンテナを残したまま、データだけを削除することになるため、止める（入っていなければ、コンテナはない）
DOCKER_UNREACHABLE=0
if [ "$HAVE_DOCKER" -eq 0 ] && command -v docker >/dev/null 2>&1; then DOCKER_UNREACHABLE=1; fi

CONTAINERS=''
VOLUMES=''
IMAGES=''
OTHER_CONTAINERS=0
OTHER_IMAGES=0
SMOKE_IMAGE=0
if [ "$HAVE_DOCKER" -eq 1 ]; then
  CONTAINERS=$(docker ps -a --filter label=com.docker.compose.project=mirune --format '{{.Names}}' 2>/dev/null </dev/null || true)
  VOLUMES=$(docker volume ls -q --filter label=com.docker.compose.project=mirune 2>/dev/null </dev/null || true)
  IMAGES=$(mirune_images "$DEPLOY_DIR")
  all_c=$(docker ps -a -q 2>/dev/null </dev/null | awk 'NF' | wc -l | tr -d ' ')
  own_c=$(printf '%s\n' "$CONTAINERS" | awk 'NF' | wc -l | tr -d ' ')
  OTHER_CONTAINERS=$((all_c - own_c))
  all_i=$(docker image ls --format '{{.Repository}}:{{.Tag}}' 2>/dev/null </dev/null | awk 'NF' | wc -l | tr -d ' ')
  own_i=$(printf '%s\n' "$IMAGES" | awk 'NF' | wc -l | tr -d ' ')
  OTHER_IMAGES=$((all_i - own_i))
  if docker image inspect ubuntu:24.04 >/dev/null 2>&1 </dev/null; then SMOKE_IMAGE=1; fi
fi

TS_CMD=''
SERVED=0
if [ "$IS_WSL" -eq 0 ] && TS_CMD=$(tailscale_cmd); then
  case "$("$TS_CMD" serve status 2>/dev/null </dev/null || true)" in
    *"127.0.0.1:$WEB_PORT"*) SERVED=1 ;;
    *"127.0.0.1:${OLD_WEB_PORT:-none}"*) SERVED=1; WEB_PORT=$OLD_WEB_PORT ;;
  esac
fi

# pkg_installedはlib.sh
# $1=aptの配布元の一覧のファイル。Miruneのインストーラーが置いたもの（先頭の注釈。docs/design/installer.md §14）なら成功
set_by_installer() {
  grep -qsF "$SETUP_MARK" "$(fs_path "$1")"
}
DOCKER_PKGS=''
for p in docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin docker-ce-rootless-extras; do
  if pkg_installed "$p"; then DOCKER_PKGS="$DOCKER_PKGS $p"; fi
done
TOOLKIT_PKGS=''
for p in nvidia-container-toolkit nvidia-container-toolkit-base libnvidia-container-tools libnvidia-container1; do
  if pkg_installed "$p"; then TOOLKIT_PKGS="$TOOLKIT_PKGS $p"; fi
done

# インストーラーか画面（docs/design/disk-wizard.md §5.4）が /etc/fstab に足した行（印の注釈の次の行）のマウント先（docs/design/installer.md §16.4）
FSTAB_TARGETS=$(awk -v m="$FSTAB_MARK" -v w="$FSTAB_MARK_WIZARD" '(prev == m || prev == w) && !/^[[:space:]]*#/ && NF >= 2 { print $2 } { prev = $0 }' \
  "$(fs_path /etc/fstab)" 2>/dev/null || true)

# インストーラーが作った親のディレクトリ（インストールの記録）。データを削除したあと、空なら消す
CREATED_DIRS=''
if [ -f "$STATE_DIR/created-dirs" ]; then CREATED_DIRS=$(sort -r "$STATE_DIR/created-dirs" | awk 'NF && !seen[$0]++'); fi

# 項目がこのマシンにあるか
optional_present() {
  case "$1" in
    recordings) [ -e "$RING_ROOT" ] ;;
    archive) [ -e "$ARCHIVE_ROOT" ] ;;
    backup) [ -e "$BACKUP_ROOT" ] ;;
    build-cache) [ "$HAVE_DOCKER" -eq 1 ] ;;
    smoke-image) [ "$SMOKE_IMAGE" -eq 1 ] ;;
    docker) [ -n "$DOCKER_PKGS" ] ;;
    nvidia-toolkit) [ -n "$TOOLKIT_PKGS" ] ;;
    fstab) [ -n "$FSTAB_TARGETS" ] ;;
    repository) [ -d "$REPO_DIR/.git" ] || [ -f "$REPO_DIR/pnpm-lock.yaml" ] ;;
  esac
}

# $1=項目。データは「削除」、ソフト（Docker、Toolkit）は「アンインストール」
optional_verb() {
  case "$1" in
    docker | nvidia-toolkit) printf 'アンインストール' ;;
    *) printf '削除' ;;
  esac
}

optional_label() {
  case "$1" in
    recordings) printf '全録の録画（%s）' "$RING_ROOT" ;;
    archive) printf '変換済みの番組と、残した番組（%s）' "$ARCHIVE_ROOT" ;;
    backup) printf '設定と番組情報のバックアップ（%s）' "$BACKUP_ROOT" ;;
    build-cache) printf 'Dockerのビルドの一時データ（このマシンのほかのプロジェクトの分も削除されます）' ;;
    smoke-image) printf 'GPUの確認に取得したイメージ（ubuntu:24.04。ほかで使用していれば再取得になります）' ;;
    docker)
      printf 'Docker EngineとCompose（%s' "${DOCKER_PKGS# }"
      if set_by_installer /etc/apt/sources.list.d/docker.list; then printf '。Miruneのインストーラーが導入したものです'; fi
      if [ "$OTHER_CONTAINERS" -gt 0 ] || [ "$OTHER_IMAGES" -gt 0 ]; then
        printf '。Mirune以外のコンテナ%s個とイメージ%s個も削除されます' "$OTHER_CONTAINERS" "$OTHER_IMAGES"
      fi
      printf '）'
      ;;
    nvidia-toolkit)
      printf 'NVIDIA Container Toolkit（%s' "${TOOLKIT_PKGS# }"
      if set_by_installer /etc/apt/sources.list.d/nvidia-container-toolkit.list; then printf '。Miruneのインストーラーが導入したものです'; fi
      printf '）'
      ;;
    fstab)
      printf 'インストーラーが/etc/fstabに追加した、録画用のディスクの行（%s）。削除すると、次の起動から自動でマウントされなくなります。ディスクの中身は削除しません' \
        "$(printf '%s\n' "$FSTAB_TARGETS" | awk 'NF { printf "%s%s", (n++ ? "、" : ""), $0 }')"
      ;;
    repository) printf 'このリポジトリ（%s）' "$REPO_DIR" ;;
  esac
}

# --- 一覧 -----------------------------------------------------------------------

say 'Miruneのアンインストール'
say "リポジトリ：$REPO_DIR"
if [ "$IS_WSL" -eq 1 ]; then
  say '情報：Windows（WSL2）の上で動作しています。Windows側のアンインストーラーから実行すると、distroごと削除できます（docs/runbook/install-windows.md）。'
fi
say ''
say '必ず削除するもの（Miruneの環境）：'
n=$(printf '%s\n' "$CONTAINERS" | awk 'NF' | wc -l | tr -d ' ')
say "  コンテナ：${n}個$(if [ "$n" -gt 0 ]; then printf '（%s）' "$(printf '%s\n' "$CONTAINERS" | awk 'NF' | paste -s -d' ' -)"; fi)"
n=$(printf '%s\n' "$VOLUMES" | awk 'NF' | wc -l | tr -d ' ')
say "  名前つきボリューム：${n}個"
n=$(printf '%s\n' "$IMAGES" | awk 'NF' | wc -l | tr -d ' ')
say "  イメージ：${n}個$(if [ "$n" -gt 0 ]; then printf '（%s）' "$(printf '%s\n' "$IMAGES" | awk 'NF' | paste -s -d' ' -)"; fi)"
if [ "$DOCKER_UNREACHABLE" -eq 1 ]; then
  say '  （Dockerに接続できないため、コンテナとイメージは確認できません。このまま実行すると、コンテナを残したままデータのみを削除してしまうため、停止します。Dockerを起動するか、dockerグループの権限を付与してから実行してください）'
elif [ "$HAVE_DOCKER" -eq 0 ]; then
  say '  （Dockerが導入されていないため、コンテナとイメージはありません）'
fi
# 必ず削除するデータの置き場（同じパスは1回）
DATA_DIRS=$(printf '%s\n' "$DATA_DIR" "$DB_DIR" "$WORK_ROOT" "$HLS_ROOT" | awk '!seen[$0]++')
say_data_dir() {
  case "$1" in
    "$DATA_DIR") say "  設定と作業データ：$1" ;;
    "$DB_DIR") say "  データベース：$1" ;;
    "$WORK_ROOT") say "  変換の作業領域：$1" ;;
    "$HLS_ROOT") say "  再生の一時ファイル：$1" ;;
  esac
}
for d in $DATA_DIRS; do
  [ -e "$d" ] || continue
  say_data_dir "$d"
done
for f in "$ENV_FILE" "$DEPLOY_DIR/compose.local.yml" "$STATE_DIR" "$UPDATE_STATE"; do
  [ ! -e "$f" ] || say "  設定ファイル：$f"
done
if [ "$SERVED" -eq 1 ]; then say "  tailscale serveの設定（httpsの443 → 127.0.0.1:$WEB_PORT）"; fi
# 録画用のディスクの見張り（docs/design/installer.md §17.4）と、置き場所の目印
WATCH_FILES=''
for f in /etc/systemd/system/mirune-storage-watch.timer /etc/systemd/system/mirune-storage-watch.service \
  /etc/systemd/system/docker.service.d/mirune-storage.conf; do
  if [ -f "$(fs_path "$f")" ]; then WATCH_FILES="$WATCH_FILES $f"; fi
done
if [ -n "$WATCH_FILES" ]; then say "  録画用のディスクの監視（systemd：${WATCH_FILES# }）"; fi
# 廃止したLAN越しのカードリーダーの、待機のサービスと起動のときのvhci-hcdの読み込み、接続の設定（docs/design/tuner-pc-decode.md §5.3）。
# 導入したusbipのツール（パッケージ）は残る
CARD_FILES=''
for f in "$CARD_USBIP_UNIT" "$CARD_USBIP_MODULES"; do
  if [ -f "$(fs_path "$f")" ]; then CARD_FILES="$CARD_FILES $f"; fi
done
CARD_LEFT=0
if card_usbip_leftover "$DATA_DIR"; then CARD_LEFT=1; fi
if [ "$CARD_LEFT" -eq 1 ]; then say "  廃止したLAN越しのカードリーダー（待機のサービス、起動のときの読み込み、接続の設定${CARD_FILES:+：${CARD_FILES# }}）"; fi
MARKER_FILES=''
for d in "$RING_ROOT" "$ARCHIVE_ROOT" "$BACKUP_ROOT"; do
  if [ -f "$d/$STORAGE_MARKER" ]; then MARKER_FILES="$MARKER_FILES $d/$STORAGE_MARKER"; fi
done
if [ -n "$MARKER_FILES" ]; then say "  置き場所の目印：${MARKER_FILES# }"; fi
if [ -e "$EXPORT_ROOT" ]; then
  say ''
  say "削除しないもの：録画のバックアップ用の置き場所（$EXPORT_ROOT）と、その下にマウントしたNASなどのファイル。/etc/fstab のマウントの行も残ります。"
fi
say ''

# 確かめてから削除するもの
CHOSEN=''
PRESENT=''
for k in $OPTIONAL_KEYS; do
  if optional_present "$k"; then PRESENT="$PRESENT $k"; fi
done
if [ -z "$PRESENT" ]; then
  say '確認してから削除するもの：このマシンにはありません。'
elif [ "$DRY_RUN" -eq 1 ] || [ "$YES" -eq 1 ]; then
  say '確認してから削除するもの（--withで指定したもののみ削除します）：'
  for k in $PRESENT; do
    if with_has "$k"; then mark="$(optional_verb "$k")    "; CHOSEN="$CHOSEN $k"; else mark='残す    '; fi
    say "  $mark$k  $(optional_label "$k")"
  done
else
  say '次のものは、1つずつ確認します（行うときはy。何も入力しなければ残します）。'
  for k in $PRESENT; do
    if with_has "$k"; then
      CHOSEN="$CHOSEN $k"
      say "  $(optional_verb "$k")    $(optional_label "$k")（--withの指定）"
      continue
    fi
    printf '  %sを%sしますか？ [y/N] ' "$(optional_label "$k")" "$(optional_verb "$k")"
    reply=''
    read -r reply || reply=''
    case "$reply" in
      y | Y | yes | Yes) CHOSEN="$CHOSEN $k" ;;
    esac
  done
fi
for k in $WITH_LIST; do
  case " $PRESENT " in *" $k "*) ;; *) say "  情報    $k はこのマシンにないため、スキップします。" ;; esac
done

chosen_has() {
  case " $CHOSEN " in *" $1 "*) return 0 ;; esac
  return 1
}

# 残す置き場（削除するデータの置き場の中にあっても、削除しない）
KEEP=''
chosen_has recordings || KEEP="$KEEP
$RING_ROOT"
chosen_has archive || KEEP="$KEEP
$ARCHIVE_ROOT"
chosen_has backup || KEEP="$KEEP
$BACKUP_ROOT"
if [ -e "$EXPORT_ROOT" ]; then KEEP="$KEEP
$EXPORT_ROOT"; fi

if [ "$DRY_RUN" -eq 1 ]; then
  say ''
  say '--dry-runのため、何も変更していません。'
  exit 0
fi

# --- 確認 -----------------------------------------------------------------------

if [ "$DOCKER_UNREACHABLE" -eq 1 ]; then
  die 'Dockerに接続できません。コンテナを残したまま、データのみを削除しないよう、何も変更せずに停止します。Dockerを起動するか（sudo systemctl start docker）、再度ログインして、dockerグループの権限を付与してから、もう一度実行してください。'
fi

say ''
say 'この操作は取り消しできません。上の「必ず削除するもの」と、削除すると回答したものを削除します。'
if [ -n "$KEEP" ]; then
  say '残すもの：'
  printf '%s\n' "$KEEP" | awk 'NF' | while IFS= read -r k; do say "  $k"; done
fi
HOST_NAME=$(uname -n 2>/dev/null || echo this-machine)
if [ "$YES" -eq 0 ]; then
  say "続けるには、このマシンの名前をそのまま入力してください：$HOST_NAME"
  printf '> '
  answer=''
  read -r answer || answer=''
  if [ "$answer" != "$HOST_NAME" ]; then
    say ''
    say '入力がこのマシンの名前と一致しませんでした。何も変更せずに終了します。'
    say '端末から実行していないときは、--yesを指定してください。'
    exit 1
  fi
fi

PROBLEMS=0
problem() {
  warn "$*"
  PROBLEMS=$((PROBLEMS + 1))
}

# $1=パス。KEEPに入っているか
is_kept() {
  printf '%s\n' "$KEEP" | grep -qxF -- "$1"
}

# $1=パス。KEEPのどれかが、その中にあるか
has_kept_inside() {
  printf '%s\n' "$KEEP" | awk -v p="$1/" 'NF && index($0, p) == 1 { found = 1 } END { exit !found }'
}

# $1=パス。マウント先か（親とファイルシステムが違う）
is_mount_point() {
  [ "$(stat -c %d "$1" 2>/dev/null </dev/null)" != "$(stat -c %d "$(dirname "$1")" 2>/dev/null </dev/null)" ]
}

# $1=パス。削除する。残す置き場は削除せず、その上のディレクトリは中身だけを削除する。マウント先はディレクトリを残して中身を削除する
# （サブシェルで動かす：再帰しても変数が混ざらないように）
remove_tree() (
  p=$1
  [ -e "$p" ] || [ -L "$p" ] || exit 0
  if is_protected "$p" || ! valid_path "$p"; then
    warn "$p は削除しません（システムのディレクトリか、置き場所の形ではありません）。"
    exit 1
  fi
  is_kept "$p" && exit 0
  if [ -d "$p" ] && [ ! -L "$p" ] && { has_kept_inside "$p" || is_mount_point "$p"; }; then
    rc=0
    for c in "$p"/* "$p"/.[!.]* "$p"/..?*; do
      [ -e "$c" ] || [ -L "$c" ] || continue
      remove_tree "$c" || rc=1
    done
    exit "$rc"
  fi
  run_priv rm -rf -- "$p"
)

# --- 削除する -----------------------------------------------------------------------

# 見張りを先に止める（アンインストールの途中で、コンテナを起こし直さないように）
if [ -n "$WATCH_FILES" ]; then
  say ''
  say '== 録画用のディスクの監視（systemd）'
  run_priv systemctl disable --now mirune-storage-watch.timer </dev/null >/dev/null 2>&1 || true
  for f in $WATCH_FILES; do
    if run_priv rm -f "$(fs_path "$f")"; then say "  $f を削除しました。"; else problem "$f を削除できませんでした。"; fi
  done
  run_priv systemctl daemon-reload </dev/null || problem 'systemctl daemon-reloadに失敗しました。'
fi

if [ "$CARD_LEFT" -eq 1 ]; then
  say ''
  say '== 廃止したLAN越しのカードリーダー'
  remove_card_usbip "$DATA_DIR" 0
fi

say ''
say '== tailscale serveの設定'
if [ "$IS_WSL" -eq 1 ]; then
  say '  Windows（WSL2）では、Windows側で設定しています。Windows側のアンインストーラーが解除します。'
elif [ "$SERVED" -eq 1 ]; then
  if run_priv "$TS_CMD" serve --https=443 off </dev/null; then
    say '  解除しました。'
  else
    problem 'tailscale serveの設定を解除できませんでした。sudo tailscale serve --https=443 offを実行してください。'
  fi
else
  say '  Miruneの設定はありません。'
fi

say ''
say '== コンテナ・ボリューム・イメージ'
if [ "$HAVE_DOCKER" -eq 1 ]; then
  if [ -f "$DEPLOY_DIR/compose.yml" ]; then
    (cd "$DEPLOY_DIR" && compose_all down --volumes --remove-orphans) || problem 'docker compose downが失敗しました。残ったものを1つずつ削除します。'
  fi
  left=$(docker ps -a -q --filter label=com.docker.compose.project=mirune 2>/dev/null </dev/null || true)
  # shellcheck disable=SC2086 # コンテナのIDを空白で分ける
  [ -z "$left" ] || docker rm -f $left >/dev/null </dev/null || problem 'Miruneのコンテナを削除できませんでした。'
  vols=$(docker volume ls -q --filter label=com.docker.compose.project=mirune 2>/dev/null </dev/null || true)
  # shellcheck disable=SC2086
  [ -z "$vols" ] || docker volume rm -f $vols >/dev/null </dev/null || problem 'Miruneのボリュームを削除できませんでした。'
  nets=$(docker network ls -q --filter label=com.docker.compose.project=mirune 2>/dev/null </dev/null || true)
  # shellcheck disable=SC2086
  [ -z "$nets" ] || docker network rm $nets >/dev/null </dev/null || true
  if [ -n "$IMAGES" ]; then
    # shellcheck disable=SC2086 # イメージの名前は空白を含まない
    docker image rm -f $IMAGES >/dev/null </dev/null || problem 'Miruneのイメージを削除できませんでした。'
  fi
  if chosen_has smoke-image; then
    docker image rm ubuntu:24.04 >/dev/null </dev/null || problem 'ubuntu:24.04を削除できませんでした（ほかのコンテナが使用している可能性があります）。'
  fi
  if chosen_has build-cache; then
    docker builder prune -af >/dev/null </dev/null || problem 'Dockerのビルドの一時データを削除できませんでした。'
  fi
  say '  削除しました。'
else
  say '  Dockerが導入されていないため、スキップします。'
fi

say ''
say '== データ'
# 削除するもの（データの置き場と、選んだ録画など）を、子を先に、親をあとにして削除する（表示も同じ順）。
# （親を消したあとに子を消したように読めないようにする）
DEL_LIST=''
for d in $DATA_DIRS; do DEL_LIST="$DEL_LIST
$d"; done
for k in recordings archive backup; do
  chosen_has "$k" || continue
  case "$k" in
    recordings) d=$RING_ROOT ;;
    archive) d=$ARCHIVE_ROOT ;;
    backup) d=$BACKUP_ROOT ;;
  esac
  DEL_LIST="$DEL_LIST
$d"
done
# パスを逆順に並べると、子（長い同じ先頭のパス）が親より先に来る
for d in $(printf '%s\n' "$DEL_LIST" | awk 'NF && !seen[$0]++' | sort -r); do
  [ -e "$d" ] || continue
  if remove_tree "$d"; then say "  $d を削除しました。"; else problem "$d を削除しきれませんでした。"; fi
done
printf '%s\n' "$KEEP" | awk 'NF' | while IFS= read -r k; do
  [ ! -e "$k" ] || say "  $k は残しました。"
done

say ''
say '== 設定ファイル'
for f in "$ENV_FILE" "$DEPLOY_DIR/compose.local.yml" "$STATE_DIR" "$UPDATE_STATE"; do
  [ -e "$f" ] || continue
  rm -rf -- "$f" || problem "$f を削除できませんでした。"
  say "  $f を削除しました。"
done
# 置き場所の目印（残した録画の置き場所にあっても、Miruneの設定として消す。入れ直すと新しく置く）
for f in $MARKER_FILES; do
  [ -f "$f" ] || continue
  if run_priv rm -f "$f"; then say "  $f を削除しました。"; else problem "$f を削除できませんでした。"; fi
done

# インストーラーが作ったディレクトリ（置き場の親など）。空のものだけ消す（子から順に）
if [ -n "$CREATED_DIRS" ]; then
  for d in $CREATED_DIRS; do
    [ -d "$d" ] && [ ! -L "$d" ] || continue
    is_protected "$d" && continue
    is_mount_point "$d" && continue
    [ -z "$(ls -A "$d" 2>/dev/null)" ] || continue
    if run_priv rmdir "$d" </dev/null; then say "  空のディレクトリ $d を削除しました。"; fi
  done
fi

if chosen_has fstab; then
  say ''
  say '== /etc/fstab の行（録画用のディスク。中身は削除しません）'
  remove=''
  for mp in $FSTAB_TARGETS; do
    if grep -qs "^[^ ]* $mp " "$(proc_path /proc/self/mounts)"; then
      if run_priv umount "$mp" </dev/null; then
        say "  $mp のマウントを解除しました。"
      else
        problem "$mp のマウントを解除できませんでした（使用されている可能性があります）。/etc/fstab の行は残しました。"
        continue
      fi
    fi
    remove="$remove $mp"
  done
  if [ -n "$remove" ]; then
    fstab=$(fs_path /etc/fstab)
    tmp=$(mktemp)
    awk -v m="$FSTAB_MARK" -v w="$FSTAB_MARK_WIZARD" -v rm="$remove " '
      held != "" { if (index(rm, " " $2 " ")) { held = ""; next } print held; held = "" }
      $0 == m || $0 == w { held = $0; next }
      { print }
      END { if (held != "") print held }' "$fstab" >"$tmp"
    if run_priv install -m 0644 "$tmp" "$fstab"; then
      say "  /etc/fstab から削除しました：${remove# }"
      # systemdに知らせる。知らせないと、古いUUIDのmountの単位が残り、同じ場所に入れ直したとき、新しいマウントを外されることがある
      run_priv systemctl daemon-reload </dev/null || problem 'systemctl daemon-reloadに失敗しました。sudo systemctl daemon-reloadを実行してください。'
      # インストーラーが作ったマウント先は、空なら消す（入れ直したときに同じ場所を利用できるように）。
      # 空でなければ、ディスクが外れている間に書かれたもの（Dockerが置き場所を作ったものなど）なので残す
      for mp in $remove; do
        [ -d "$mp" ] || continue
        if [ -z "$(ls -A "$mp" 2>/dev/null)" ]; then
          if run_priv rmdir "$mp" </dev/null; then say "  空のマウント先 $mp を削除しました。"; fi
        else
          warn "$mp は空でないため残しました。ディスクがマウントされていない間に、このマシンのディスクに書き込まれたものです（録画用のディスクの中身ではありません）。中を確認してから削除してください。"
        fi
      done
      base=${INSTALL_DISK_BASE:-/srv/mirune}
      if [ -d "$base" ] && [ -z "$(ls -A "$base" 2>/dev/null)" ]; then run_priv rmdir "$base" </dev/null || true; fi
    else
      problem '/etc/fstab を変更できませんでした。'
    fi
    rm -f "$tmp"
  fi
fi

if chosen_has nvidia-toolkit; then
  say ''
  say '== NVIDIA Container Toolkit'
  # shellcheck disable=SC2086 # パッケージの名前を空白で分ける
  if run_priv apt-get purge -y $TOOLKIT_PKGS </dev/null; then
    run_priv rm -f /etc/apt/sources.list.d/nvidia-container-toolkit.list /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg
    say '  削除しました。'
  else
    problem 'NVIDIA Container Toolkitをアンインストールできませんでした。'
  fi
fi

if chosen_has docker; then
  say ''
  say '== Docker EngineとCompose'
  # shellcheck disable=SC2086
  if run_priv apt-get purge -y $DOCKER_PKGS </dev/null; then
    run_priv rm -rf /var/lib/docker /var/lib/containerd
    run_priv rm -f /etc/apt/sources.list.d/docker.list /etc/apt/keyrings/docker.asc /etc/apt/keyrings/docker.gpg
    say '  アンインストールしました（/etc/docker/daemon.json は残しています）。'
  else
    problem 'Docker Engineをアンインストールできませんでした。'
  fi
fi

if chosen_has repository; then
  say ''
  say '== リポジトリ'
  if is_protected "$REPO_DIR" || ! valid_path "$REPO_DIR"; then
    problem "$REPO_DIR は削除しません（システムのディレクトリか、置き場所の形ではありません）。"
  elif rm -rf -- "$REPO_DIR"; then
    say "  $REPO_DIR を削除しました。"
  else
    problem "$REPO_DIR を削除しきれませんでした。"
  fi
fi

say ''
if [ "$PROBLEMS" -gt 0 ]; then
  say "アンインストールは終わりましたが、削除できなかったものが${PROBLEMS}件あります（上の「警告」を確認してください）。"
  exit 2
fi
say 'アンインストールが終わりました。'
exit 0
