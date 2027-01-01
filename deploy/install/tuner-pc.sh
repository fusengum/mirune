#!/bin/sh
# チューナーPCを用意する（install.sh --tuner-pc の本体。POSIX sh）。設計は docs/design/tuner-pc-setup.md。
# ホストの段（チューナーのドライバー）と、受信の段（Docker、イメージ、局の検出、設定の生成、起動、案内）を続けて実行する。
# Proxmoxのホストでは、ホストの段がLXCを作成し、その中で受信の段を実行する。
# コンテナ（LXCなど）の中では、受信の段のみを実行する。
# このファイルは deploy/mirakc/、deploy/tuner-pc/、install/lib.sh のみがある置き場でも動作するようにする。
# 試験のために差し替えられる環境変数は、lib.shのものと、MIRUNE_TUNER_DATA_DIR（状態の置き場）。

# A_<鍵> はlib.shのaskがevalで設定する
# shellcheck disable=SC2154
set -eu
umask 077

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
DEPLOY_DIR=$(cd "$SCRIPT_DIR/.." && pwd)

if [ ! -f "$DEPLOY_DIR/tuner-pc/compose.yml" ] || [ ! -f "$DEPLOY_DIR/mirakc/Dockerfile" ] || [ ! -f "$SCRIPT_DIR/lib.sh" ]; then
  echo 'エラー：Miruneのリポジトリの中から実行されていません。' >&2
  echo 'リポジトリを取得して（git clone）、その中の deploy/install/install.sh --tuner-pc を実行してください。' >&2
  exit 1
fi
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"
SETUP_KEYS="$SETUP_KEYS LNB_POWER RECREATE CARD_READER MIRUNE_SERVER INSTALL_NFTABLES ALLOW_USB_IN_VM CT_CREATE CT_ID CT_STORAGE CT_BRIDGE CT_ADDRESS CT_GATEWAY CT_NAMESERVER CT_VLAN CT_DESTROY"

ORIG_ARGS=''
for _a in "$@"; do ORIG_ARGS="$ORIG_ARGS $(sq "$_a")"; done

STATE_DIR=${INSTALL_STATE_DIR:-$DEPLOY_DIR/.install-state}/tuner-pc
LOCAL_FILE=$DEPLOY_DIR/tuner-pc/compose.local.yml
MIRUNE_TUNER_DATA_DIR=${MIRUNE_TUNER_DATA_DIR:-/var/lib/mirune-tuner}
MIRAKC_DIR=$MIRUNE_TUNER_DATA_DIR/mirakc
ISDB_DIR=$MIRAKC_DIR/isdb-scan.d
ISDB_SERVICE=mirakc
COMPOSE_FILE=$DEPLOY_DIR/tuner-pc/compose.yml:$LOCAL_FILE
BUILDX_NO_DEFAULT_ATTESTATIONS=1
export MIRUNE_TUNER_DATA_DIR COMPOSE_FILE BUILDX_NO_DEFAULT_ATTESTATIONS
PORT=40772
# Proxmoxのホストで作成するLXCのホスト名とタグ。CTIDと、渡したdevNは、ホストの状態ファイルに記録する
CT_NAME=mirune-tuner
CT_DIR=/opt/mirune-tuner
HOST_FILE=$MIRUNE_TUNER_DATA_DIR/host.env
# Proxmoxのホストに配置する、起動のときにデバイスとLXCを揃える仕組み（docs/design/tuner-pc-setup.md §4.6）
SYNC_DIR=$(fs_path /usr/local/lib/mirune-tuner)
SYNC_UNIT=$(fs_path /etc/systemd/system/mirune-tuner-sync.service)
SYNC_RULES=$(fs_path /etc/udev/rules.d/99-mirune-tuner.rules)
SYNC_NAME=mirune-tuner-sync.service
# Proxmoxのホストで、カードリーダーをLXCに渡す行と、LXCの中から使用できるようにするudevの規則（docs/design/tuner-pc-decode.md §3.2）
PVE_LXC_DIR=$(fs_path /etc/pve/lxc)
# LXCの設定に足す、カードリーダー（/dev/bus/usb）を渡す2行。注釈の行で印を付けない（Proxmoxは「#」の行を設定の先頭の
# 説明に移し、ASCII以外をURLの形にするため、印が2行から離れる）。2行の中身そのもので見分ける
CARD_LINE_CGROUP='lxc.cgroup2.devices.allow: c 189:* rwm'
CARD_LINE_MOUNT='lxc.mount.entry: /dev/bus/usb dev/bus/usb none bind,optional,create=dir'
# LXCの設定の2行に付く印の行（そのままの形と、Proxmoxが書き換えた形）。削除のときに一緒に消す
CARD_MARK_OLD='# Miruneのチューナーのインストーラーが足しました（docs/design/tuner-pc-decode.md §3.2）'
CARD_MARK_OLD_ENCODED='# Mirune%E3%81%AE%E3%83%81%E3%83%A5%E3%83%BC%E3%83%8A%E3%83%BC%E3%81%AE%E3%82%A4%E3%83%B3%E3%82%B9%E3%83%88%E3%83%BC%E3%83%A9%E3%83%BC%E3%81%8C%E8%B6%B3%E3%81%97%E3%81%BE%E3%81%97%E3%81%9F'
CARD_RULES=$(fs_path /etc/udev/rules.d/99-mirune-card.rules)
# 待ち受けの接続元をMiruneのアドレスに限るnftablesの規則と、起動のたびに読み込むサービス（docs/design/tuner-pc-decode.md §4）
FW_TABLE=mirune_tuner
FW_FILE=$(fs_path /etc/mirune-tuner/firewall.nft)
FW_UNIT=$(fs_path /etc/systemd/system/mirune-tuner-firewall.service)
FW_NAME=mirune-tuner-firewall.service

usage() {
  cat <<'USAGE'
使用方法：./deploy/install/install.sh --tuner-pc [オプション]

  このマシンを、Miruneがネットワーク越しに使用するチューナーPCにします。ドライバーの導入、受信の仕組みの用意、
  局の検出、起動までを行い、Miruneに登録するアドレスを案内します。途中で停止したときは、同じコマンドをもう一度実行できます。
  Proxmoxのホストでは、コンテナ（LXC）を作成して、その中に受信の仕組みを用意します（rootで実行します）。

オプション：
  --check              前提の確認のみを行います（何も変更しません）
  --dry-run            行うことを表示して終了します（何も変更しません）
  --yes                質問に回答せず、既定値で進めます（--setと --answersの指定は使用します）
  --answersファイル    質問の回答をKEY=VALUEの形で記述したファイル
  --set KEY=VALUE      質問の回答を1つ指定します（何回でも指定できます）
  --rescan             受信できる局を再検出します（検出の間は受信が停止します）
  --uninstall          チューナーPCを削除します（ドライバーとDockerは残ります）
  --text               質問を画面（ウィザード）ではなく、文字で1つずつ表示します
  -h, --help           この説明を表示します

質問の鍵：
  INSTALL_TUNER_DRIVER INSTALL_DOCKER（yes / no）
  LNB_POWER（BS・CSのアンテナへ、チューナーから電源を供給する。yes / no。既定はno）
  SCAN_CHANNELS（受信できる局を検出する。約6分。yes / no。既定は初回がyes、2回目以降はno）
  RECREATE（受信を約1分中断して、設定を反映する。yes / no。既定はyes）
  ALLOW_USB_IN_VM（仮想マシンにUSBで接続したチューナーを使用する。yes / no。既定はno）
  MIRUNE_SERVER（このチューナーPCを使用するMiruneのIPv4アドレス。カンマ区切りで複数。ほかのアドレスからは接続できなくなります）
  INSTALL_NFTABLES（接続元を制限するため、nftablesを導入する。yes / no。既定はyes）
  CARD_READER（B-CASのカードリーダーで復号する。yes / no。既定はyes。noにすると、Miruneで録画できません）

Proxmoxのホストでの質問の鍵：
  CT_CREATE（コンテナを作成する。yes / no） CT_ID（番号） CT_STORAGE（ディスクを配置するストレージ）
  CT_BRIDGE（ブリッジ） CT_ADDRESS（dhcpか、192.0.2.20/24の形） CT_GATEWAY（アドレスを固定にするとき）
  CT_NAMESERVER（IPv4のDNSサーバー） CT_VLAN（VLANの番号）
  CT_DESTROY（--uninstallで、コンテナを削除する。yes / no。既定はyes）

終了コード：0=完了、1=停止した、2=完了したが確認が必要な点がある
USAGE
}

CHECK_ONLY=0
DRY_RUN=0
YES=0
RESCAN=0
UNINSTALL=0
TEXT_ONLY=0
ANSWERS_FILE=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --tuner-pc) shift ;;
    --check) CHECK_ONLY=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --yes | -y) YES=1; shift ;;
    --rescan) RESCAN=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --text) TEXT_ONLY=1; shift ;;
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
if [ "$YES" -eq 1 ] || [ "$CHECK_ONLY" -eq 1 ] || [ "$DRY_RUN" -eq 1 ]; then TEXT_ONLY=1; fi
tui_init "$TEXT_ONLY"
TUI_BACKTITLE='チューナーPCの用意'
PROMPT=1
[ "$YES" -eq 0 ] || PROMPT=0
SAVED=$(cat "$STATE_DIR/answers.env" 2>/dev/null || true)

CURRENT='（開始前）'
FINISHED=0
TMP_FILES=''
# 局の検出のために受信の仕組みを停止している間は1（途中で終わっても、元に戻す）
STOPPED=0
LOG_TMP=$(mktemp)

step() {
  CURRENT=$1
  say ''
  say "== $1"
}

# shellcheck disable=SC2329 # trap（EXIT）から呼ばれる
on_exit() {
  rc=$?
  [ "$STOPPED" -eq 0 ] || compose up -d mirakc || true
  flush_log
  # sudoで実行したときは、作成したものを実行したユーザーの所有にする（次にsudoなしで実行できるように）
  if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_UID-}" ]; then
    for _f in "$STATE_DIR" "$LOCAL_FILE"; do
      [ ! -e "$_f" ] || chown -R "$SUDO_UID:${SUDO_GID:-$SUDO_UID}" "$_f" 2>/dev/null || true
    done
  fi
  # shellcheck disable=SC2086
  rm -f $TMP_FILES "$LOG_TMP"
  if [ "$rc" -ne 0 ] && [ "$FINISHED" -eq 0 ]; then
    _what='用意'
    [ "$UNINSTALL" -eq 0 ] || _what='削除'
    printf '\nチューナーPCの%sを途中で中止しました（手順：%s）。\n' "$_what" "$CURRENT" >&2
    echo '原因を修正してから、同じコマンドをもう一度実行してください。' >&2
  fi
}
trap on_exit EXIT
trap 'exit 130' INT TERM HUP

finish() {
  FINISHED=1
  tui_flush
  if [ "$WARNINGS" -gt 0 ]; then
    say "完了しましたが、確認が必要な点が${WARNINGS}件あります（上の「警告」を確認してください）。"
    exit 2
  fi
  exit 0
}

# 停止する理由を示して終了する
stop_here() {
  FINISHED=1
  die "$1"
}

# --- 1. 前提の確認 -----------------------------------------------------------

# 実行する環境を確かめる。IN_CONTAINERが1なら、受信の段のみ
check_environment() {
  [ "$(uname -s)" = Linux ] || stop_here 'このOSには対応していません。既存のMirakurunを使用するときは、MiruneにそのURLを登録してください（docs/runbook/tuner-pc-mirakurun.md）。'
  if is_wsl2; then
    stop_here 'Windows（WSL2）は、チューナーPCにできません。チューナーをつないだLinuxのマシンを使用するか、既存のMirakurunのURLをMiruneに登録してください（docs/runbook/tuner-pc-mirakurun.md）。'
  fi
  _mirune=''
  if command -v docker >/dev/null 2>&1; then
    _mirune=$(docker ps -a -q --filter label=com.docker.compose.project=mirune 2>/dev/null </dev/null | head -n 1 || true)
  fi
  if [ -f "$DEPLOY_DIR/.env" ] || [ -n "$_mirune" ]; then
    stop_here 'このマシンにはMiruneが導入されています。このマシンのチューナーは、Miruneが直接使用します。'
  fi
  IN_CONTAINER=0
  IS_PVE=0
  if is_proxmox_host; then
    IS_PVE=1
    return 0
  fi
  if is_container; then
    IN_CONTAINER=1
    return 0
  fi
  docker_repo_target >/dev/null ||
    stop_here 'このOSには対応していません（対応：UbuntuのLTS、Debian 12以降）。既存のMirakurunを使用するときは、MiruneにそのURLを登録してください（docs/runbook/tuner-pc-mirakurun.md）。'
}

detect_devices() {
  DET_DVB=no
  if detect_dvb; then DET_DVB=yes; fi
  DET_NODES=$(detect_tuner_nodes)
}

has_devices() {
  [ "$DET_DVB" = yes ] || [ -n "$DET_NODES" ]
}

running_container() {
  command -v docker >/dev/null 2>&1 || return 0
  docker ps -q --filter label=com.docker.compose.project=mirune-tuner 2>/dev/null </dev/null | head -n 1
}

# このマシンのIPv4アドレス（コンテナ用の内部のものを除く）
ipv4_lines() {
  ip -4 -o addr show scope global 2>/dev/null </dev/null | awk '$2 !~ /^(docker|br-|veth)/'
}

# IPv4アドレスが、すべてグローバルアドレスなら成功（LANのアドレスもTailscaleのアドレスもない）
global_only() {
  _ips=$(ipv4_lines | awk '{ print $4 }')
  [ -n "$_ips" ] &&
    ! printf '%s\n' "$_ips" | grep -qE '^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.)'
}

# Dockerを導入するか、グループへの追加が必要かを調べる
plan_docker() {
  DOCKER_PLAN=''
  DOCKER_GROUP_ADD=0
  SETUP_USER=$(id -un)
  if ! command -v docker >/dev/null 2>&1; then
    conflicts=$(docker_conflicts)
    if [ -n "$conflicts" ]; then
      fail "Dockerが見つかりませんが、Dockerと競合するパッケージ（${conflicts# }）が導入されています。インストーラーは置き換えません。" '手順書3.2「Docker」を確認してください。'
    elif ! docker_repo_target >/dev/null; then
      fail 'Dockerが見つかりません。このOSには、インストーラーがDockerを導入できません。' '手順書3.2「Docker」に従って導入してください。'
    else
      DOCKER_PLAN=engine
      if [ "$(id -u)" -ne 0 ] && ! user_in_docker_group "$SETUP_USER"; then DOCKER_GROUP_ADD=1; fi
    fi
  elif ! docker info >/dev/null 2>&1 </dev/null; then
    if [ "$(id -u)" -ne 0 ] && ! user_in_docker_group "$SETUP_USER"; then
      DOCKER_GROUP_ADD=1
    else
      fail 'Dockerに接続できません。' 'Dockerが動作しているか確認してください（sudo systemctl enable --now docker）。'
    fi
  else
    cv=$(docker compose version --short 2>/dev/null </dev/null || true)
    if [ -z "$cv" ] || ! version_ge "$cv" 2.20; then
      if docker_repo_target >/dev/null && pkg_installed docker-ce; then
        DOCKER_PLAN=compose
      else
        fail "Docker Composeが古いか、見つかりません（${cv:-なし}。2.20以上が必要です）。" '手順書3.2「Docker」に従って導入してください。'
      fi
    fi
  fi
}

# 見つかったチューナーの機器を表示し、仮想マシンのUSBのチューナーなら停止の理由にする
report_tuner_hw() {
  pass "チューナーの機器：$(printf '%s\n' "$DET_TUNER_HW" | awk -F'|' 'NF { printf "%s%s", (n++ ? "、" : ""), $1 }')"
  vm_tuners=$(usb_tuner_in_vm)
  [ -n "$vm_tuners" ] || return 0
  allow=$(norm_yesno "$(kv_get "$PRESETS" ALLOW_USB_IN_VM)" || true)
  if [ "$allow" = yes ]; then
    warn "$(usb_tuner_vm_message "$vm_tuners")"
  else
    fail "$(usb_tuner_vm_message "$vm_tuners")" 'このマシンで受信するときは、--set ALLOW_USB_IN_VM=yesを指定してください。'
  fi
}

# 復号に使うB-CASのカードリーダー（docs/design/tuner-pc-decode.md §3.1）。USE_CARDをyesかnoにする
check_card_reader() {
  USE_CARD=yes
  _card=$(norm_yesno "$(kv_get "$PRESETS" CARD_READER)" || true)
  if [ "$_card" = no ]; then
    USE_CARD=no
    warn 'カードリーダーを使用せずに用意します。このチューナーPCは復号しないため、Miruneに登録しても録画できません。'
    return 0
  fi
  if detect_card_reader; then
    pass 'B-CASのカードリーダーがあります（このチューナーPCで復号します）'
    ! host_pcscd_active ||
      warn 'このマシンでpcscd（カードリーダーを使用するサービス）が動作しています。受信の仕組みとカードリーダーを取り合うため、停止してください（sudo systemctl disable --now pcscd.socket pcscd.service）。'
  elif [ "$IN_CONTAINER" -eq 1 ]; then
    fail 'B-CASのカードリーダーが見つかりません。' 'ホストにカードリーダーを接続し、このコンテナに渡してください（カードリーダーなしで進めるときは --set CARD_READER=no）。'
  else
    fail 'B-CASのカードリーダーが見つかりません。' 'このマシンにカードリーダーを接続してから、もう一度実行してください（カードリーダーなしで進めるときは --set CARD_READER=no）。'
  fi
}

# 接続元の制限に使うnftables。なければ導入する（NFT_PLANを1にする）
check_nftables() {
  NFT_PLAN=0
  if command -v nft >/dev/null 2>&1; then
    pass 'nftablesがあります（待ち受けの接続元を、Miruneのアドレスに限ります）'
  elif docker_repo_target >/dev/null || [ "$IN_CONTAINER" -eq 1 ]; then
    NFT_PLAN=1
    pass 'nftablesを導入します（待ち受けの接続元を、Miruneのアドレスに限ります）'
  else
    fail 'nftablesが見つかりません。' 'nftablesを導入してから、もう一度実行してください。'
  fi
}

check_prerequisites() {
  step '前提の確認'
  command -v ss >/dev/null 2>&1 || fail '次のプログラムが見つかりません：ss' 'iproute2を導入してください。'
  plan_docker
  if [ -n "$(running_container)" ]; then
    pass "ポート$PORTは、このチューナーPCが使用しています"
  elif proc=$(port_listener "$PORT" 0.0.0.0); then
    fail "ポート$PORTは、すでに$procが使用しています。" '停止してから、もう一度実行してください。'
  else
    pass "ポート$PORTは空いています"
  fi
  if global_only; then
    fail 'このマシンのIPv4アドレスが、グローバルアドレスのみです。インターネットに公開されるため、用意しません。' 'ルーターの内側のLANに接続してから実行してください。'
  fi
  detect_devices
  TUNER_PLAN=''
  if [ "$IN_CONTAINER" -eq 0 ]; then
    DET_TUNER_HW=$(detect_tuner_hw | sort -u)
    if [ -n "$DET_TUNER_HW" ]; then
      report_tuner_hw
      TUNER_PLAN=$(tuner_drivers_needed "$DET_TUNER_HW")
    fi
  fi
  check_card_reader
  check_nftables
  if has_devices; then
    pass 'チューナーのデバイスがあります'
  elif [ "$IN_CONTAINER" -eq 1 ]; then
    fail 'チューナーのデバイスが見つかりません。' 'ホストでドライバーを導入し、デバイスをこのコンテナに渡してください。'
  elif [ -z "$TUNER_PLAN" ]; then
    fail 'チューナーが見つかりません。' 'チューナーの接続を確認してください。'
  fi
}

# --- 2. ホストの段（チューナーのドライバー） -------------------------------------

install_drivers() {
  [ -n "$TUNER_PLAN" ] || return 0
  step 'チューナーのドライバーの導入'
  if printf '%s' "$TUNER_PLAN" | grep -q px4_drv && secure_boot_enabled; then
    warn 'Secure Bootが有効です。px4_drvを導入したあと、ドライバーの鍵の登録（再起動して「Enroll MOK」を選択する）が必要になることがあります（手順書3.5）。'
  fi
  ask INSTALL_TUNER_DRIVER "このマシンのチューナーのドライバー（$TUNER_PLAN）を導入して読み込みます。よいですか？（yes / no）" yes yesno
  if [ "$A_INSTALL_TUNER_DRIVER" = no ]; then
    has_devices || stop_here 'ドライバーがないと、チューナーを使用できません。手順書3.5に従って導入してから、もう一度実行してください。'
    warn "チューナーのドライバー（$TUNER_PLAN）を導入せずに進めます。"
    return 0
  fi
  install_tuner_drivers "$TUNER_PLAN" "$(os_release_value ID)"
  detect_devices
  has_devices ||
    stop_here 'チューナーのデバイスが、まだ見つかりません。再起動してから、もう一度実行してください。仮想マシンにこのチューナーをパススルーしているときは、パススルーを外して仮想マシンを停止するか、チューナーを取り外して、再接続してください。'
}

# --- 3. 受信の段 -------------------------------------------------------------

install_docker() {
  [ -n "$DOCKER_PLAN" ] || [ "$DOCKER_GROUP_ADD" -eq 1 ] || return 0
  step 'Dockerの準備'
  ask INSTALL_DOCKER 'Dockerを導入しますか？（yes / no）' yes yesno
  [ "$A_INSTALL_DOCKER" = yes ] || stop_here 'Dockerを準備せずに終了します。手順書3.2に従って準備してから、もう一度実行してください。'
  if [ -n "$DOCKER_PLAN" ]; then
    # shellcheck disable=SC2046 # 「OS 名前」を2つに分ける
    setup_docker_repo $(docker_repo_target)
    pkgs='docker-compose-plugin docker-buildx-plugin'
    if [ "$DOCKER_PLAN" = engine ]; then
      write_daemon_json
      pkgs="docker-ce docker-ce-cli containerd.io $pkgs"
    fi
    apt_run update -q >/dev/null || die 'パッケージの一覧を取得できませんでした。インターネットに接続されているか確認してください。'
    say "  導入しています：$pkgs"
    # shellcheck disable=SC2086 # パッケージの名前を空白で分ける
    apt_run install -y $pkgs >/dev/null || die "パッケージ（$pkgs）をインストールできませんでした。上の表示で原因を確認してください。"
    [ "$DOCKER_PLAN" != engine ] || run_priv systemctl enable --now docker.service >/dev/null ||
      die 'Dockerを起動できませんでした（journalctl -u dockerで原因を確認してください）。'
  fi
  if [ "$DOCKER_GROUP_ADD" -eq 1 ]; then
    run_priv usermod -aG docker "$SETUP_USER" || die "ユーザー（$SETUP_USER）をdockerグループに追加できませんでした。"
    say "  ユーザー（$SETUP_USER）をdockerグループに追加しました。"
    flush_log
    reexec_in_docker_group "$SCRIPT_DIR/tuner-pc.sh" "$ORIG_ARGS"
  fi
}

# デバイスの定義を書き、イメージをビルドする
build_image() {
  step 'イメージのビルド（数分かかります）'
  mkdir -p "$STATE_DIR"
  chmod 700 "$STATE_DIR"
  LOG_KEEP=1
  USE_DVB=$DET_DVB
  USE_NODES=$DET_NODES
  {
    echo '# チューナーPCのインストーラーが生成しました。手動で編集しないでください。'
    echo 'services:'
    render_service mirakc "$USE_CARD"
    if [ "$USE_CARD" = no ]; then
      printf '    environment:\n'
      printf "      PCSCD: '0'\n"
    fi
  } >"$LOCAL_FILE"
  compose build mirakc || die 'イメージをビルドできませんでした。上の表示で原因を確認してください。'
}

# チューナーの一覧（選局しない）。受信中でも実行できる
list_tuners() {
  step 'チューナーの確認'
  isdb_run list || die 'チューナーを確認できませんでした。上の表示で原因を確認してください。'
  lines=$(isdb_tuner_lines)
  [ -n "$lines" ] || die 'チューナーが見つかりませんでした。接続とドライバーを確認してください（ドライバーを導入したあとは、再起動が必要なことがあります）。'
  say 'チューナーが見つかりました：'
  printf '%s\n' "$lines" | sed 's/^/  /'
  TUNER_COUNT=$(printf '%s\n' "$lines" | wc -l | tr -d ' ')
}

has_satellite() {
  awk '/^Available ISDB-/ { sat = /ISDB-S/ } sat && /^ +\[(Chardev|V4L-DVB)\] / { found = 1 } END { exit !found }' \
    "$ISDB_DIR/tuners.txt"
}

# 前に検出した局があれば成功
has_channels() {
  grep -qE '^(gr|bs|cs)=[1-9]' "$ISDB_DIR/scan-result" 2>/dev/null
}

ask_questions() {
  ask MIRUNE_SERVER 'このチューナーPCを使用するMiruneのIPv4アドレス（例：192.0.2.10。複数あるときはカンマで区切る。ほかのアドレスからは接続できなくなります）' '' ipv4list
  A_LNB_POWER=no
  if has_satellite; then
    # 前に回答していれば、検出し直すときのみ質問する
    _prompt=$PROMPT
    [ -z "$(kv_get "$SAVED" LNB_POWER)" ] || [ "$RESCAN" -eq 1 ] || PROMPT=0
    ask LNB_POWER 'BS・CSのアンテナへ、チューナーから電源を供給しますか？（テレビやブースターから供給しているときは「いいえ」）（yes / no）' no yesno
    PROMPT=$_prompt
  fi
  A_SCAN_CHANNELS=no
  if has_channels && [ "$RESCAN" -eq 0 ]; then return 0; fi
  _def=yes
  ! has_channels || _def=no
  _note='約6分。アンテナ線をチューナーに接続してから行ってください'
  [ -z "$RUNNING" ] || _note='約6分。検出の間は受信が停止し、全録が中断します'
  ask SCAN_CHANNELS "受信できる局をいま検出しますか？（$_note）（yes / no）" "$_def" yesno
  has_channels || [ "$A_SCAN_CHANNELS" = yes ] ||
    stop_here '受信できる局を検出していないため、設定を作成できません。アンテナ線をチューナーに接続してから、もう一度実行してください。'
}

# このチューナーPCのファイルの指紋（release.jsonのhashes.tunerPcと同じ求め方）とバージョン。Miruneが読んで、更新の要否を
# 知らせる（docs/design/release-update.md §10）。更新の道具がない配置では空
TUNER_PC_HASH=''
TUNER_PC_VERSION=''
component_version() {
  [ -f "$DEPLOY_DIR/update/lib.sh" ] || return 0
  # update/lib.shのsayなどで、インストーラーの定義が置き換わらないように、サブシェルで読む
  TUNER_PC_HASH=$( (. "$DEPLOY_DIR/update/lib.sh" && paths_fingerprint "$DEPLOY_DIR/.." deploy/mirakc deploy/tuner-pc) 2>/dev/null) || TUNER_PC_HASH=''
  TUNER_PC_VERSION=$( (. "$DEPLOY_DIR/update/lib.sh" && app_version "$DEPLOY_DIR/..") 2>/dev/null) || TUNER_PC_VERSION=''
}

# mirakcが /mirune/version.json で配る内容を置く（config.shが、ファイルがあるときに配る定義を書く）
write_version_file() {
  [ -n "$TUNER_PC_HASH" ] && [ -n "$TUNER_PC_VERSION" ] || return 0
  root_put "$MIRAKC_DIR/mirune/version.json" 644 <<EOF_VERSION
{"version":"$TUNER_PC_VERSION","tunerPcHash":"$TUNER_PC_HASH"}
EOF_VERSION
  run_priv chmod 755 "$MIRAKC_DIR/mirune" </dev/null || warn "$MIRAKC_DIR/mirune の権限を変更できませんでした。"
}

# 配る定義がまだないと、設定の反映でmirakcが再起動する
needs_version_mount() {
  [ -n "$TUNER_PC_HASH" ] && [ -f "$MIRAKC_DIR/current/config.yml" ] && ! grep -q '^    /mirune:' "$MIRAKC_DIR/current/config.yml"
}

# 新しいバージョンの取得元を、このチューナーPCの更新（self-update.sh --tuner-pc）のために記録する（docs/design/release-update.md §5.2）。
# 記録があれば聞かない。記録はトークンを含むことがあるので、読む利用者のみが読める形にする（secure_release_env）
ask_release_source() {
  write_release_source
  secure_release_env
}

# 取得元の記録の持ち主を、更新（self-update.sh --tuner-pc）を実行してこれを読む利用者にし、権限を600にする。読む利用者は、
# このインストーラーを実行した利用者（sudoで実行したときはsudoした利用者、Proxmoxのホストではroot）。644で
# 作成された記録も、次の実行で直す（docs/design/release-update.md §10）
secure_release_env() {
  _rf=$MIRUNE_TUNER_DATA_DIR/release.env
  [ -f "$_rf" ] || return 0
  _uid=$(id -u)
  _gid=$(id -g)
  if [ "$_uid" -eq 0 ] && [ -n "${SUDO_UID-}" ]; then
    _uid=$SUDO_UID
    _gid=${SUDO_GID:-$SUDO_UID}
  fi
  [ "$(stat -c '%u %g %a' "$_rf" 2>/dev/null </dev/null)" != "$_uid $_gid 600" ] || return 0
  { run_priv chown "$_uid:$_gid" "$_rf" && run_priv chmod 600 "$_rf"; } </dev/null ||
    warn "$_rf の権限を変更できませんでした。取得元のトークンを記録するときは、権限を600にしてください。"
}

write_release_source() {
  _rf=$MIRUNE_TUNER_DATA_DIR/release.env
  _given=$(kv_get "$PRESETS" RELEASE_SOURCE)
  [ -z "$_given" ] && [ -f "$_rf" ] && return 0
  [ -f "$DEPLOY_DIR/update/lib.sh" ] || return 0
  if [ "$_given" = no ]; then
    echo 'MIRUNE_RELEASE_PROVIDER=none' | root_put "$_rf" 600
    return 0
  fi
  _source=$( (
    . "$DEPLOY_DIR/update/lib.sh"
    if [ -n "$_given" ] || [ "$PROMPT" -eq 1 ]; then release_source_of_tree "$DEPLOY_DIR" || exit 1; else release_source_of_file "$DEPLOY_DIR/RELEASE" || exit 1; fi
    printf '%s|%s|%s|%s\n' "$REL_PROVIDER" "$REL_REPO" "$REL_BASE_URL" "$(release_source_label)"
  ) 2>/dev/null) || return 0
  IFS='|' read -r _provider _repo _base _label <<EOF_SOURCE
$_source
EOF_SOURCE
  # 成果物の目録（deploy/RELEASE）はそのまま記録する。gitのoriginからの推定は、確認してから記録する
  if [ -z "$_given" ] && [ ! -f "$DEPLOY_DIR/RELEASE" ]; then
    ask RELEASE_SOURCE "新しいバージョンをこの取得元（$_label）から取得しますか？（yes / no）" yes yesno
    if [ "$A_RELEASE_SOURCE" != yes ]; then
      echo 'MIRUNE_RELEASE_PROVIDER=none' | root_put "$_rf" 600
      return 0
    fi
  fi
  root_put "$_rf" 600 <<EOF_REL
MIRUNE_RELEASE_PROVIDER=$_provider
MIRUNE_RELEASE_REPO=$_repo
MIRUNE_RELEASE_BASE_URL=$_base
EOF_REL
}

# 動作している受信の仕組みを作り直すか、給電の設定が変わるときは、確認を取る（局の検出をするときは、確認済み）
confirm_recreate() {
  [ -n "$RUNNING" ] && [ "$A_SCAN_CHANNELS" = no ] || return 0
  _old=$(docker inspect --format '{{.Image}}' "$RUNNING" 2>/dev/null </dev/null || true)
  _new=$(docker image inspect --format '{{.Id}}' mirune-mirakc 2>/dev/null </dev/null || true)
  _oldc=$(docker inspect --format '{{ index .Config.Labels "com.docker.compose.config-hash" }}' "$RUNNING" 2>/dev/null </dev/null || true)
  _newc=$(compose config --hash mirakc 2>/dev/null | awk '{ print $2; exit }')
  _lnb=$(kv_get "$SAVED" LNB_POWER)
  if [ "$_old" = "$_new" ] && [ "$_oldc" = "$_newc" ] && [ "${_lnb:-no}" = "$A_LNB_POWER" ] && ! needs_version_mount; then return 0; fi
  ask RECREATE 'チューナーの受信を約1分中断して、設定を反映しますか？（中断している間は、このマシンの局の全録が中断します。yes / no）' yes yesno
  if [ "$A_RECREATE" = no ]; then
    warn '設定を反映せずに終了します。反映するときは、もう一度実行してください。'
    finish
  fi
}

scan_channels() {
  [ "$A_SCAN_CHANNELS" = yes ] || return 0
  step '局の検出（約6分）'
  if [ -n "$RUNNING" ]; then
    STOPPED=1
    compose stop mirakc || die '受信を停止できませんでした。'
  fi
  ISDB_LNB=''
  [ "$A_LNB_POWER" != yes ] || ISDB_LNB=1
  if ! isdb_run scan || ! has_channels || [ "$(isdb_result_get status)" != done ]; then
    die '受信できる局を検出できませんでした。アンテナ線の接続を確認して、もう一度実行してください。'
  fi
}

# 待ち受けの接続元を、Miruneのアドレスと、このマシンの中に限る（docs/design/tuner-pc-decode.md §4）。
# 受信の仕組みを起動する前に置く（復号したストリームを、ほかの機器に出さないように）
firewall_rules() {
  echo '# チューナーPCのインストーラーが生成しました。手動で編集しないでください。'
  printf 'table inet %s\ndelete table inet %s\n' "$FW_TABLE" "$FW_TABLE"
  printf 'table inet %s {\n' "$FW_TABLE"
  printf '  chain input {\n'
  printf '    type filter hook input priority filter - 10; policy accept;\n'
  printf '    tcp dport %s iif "lo" accept\n' "$PORT"
  printf '    tcp dport %s ip saddr { %s } accept\n' "$PORT" "$(printf '%s' "$A_MIRUNE_SERVER" | sed 's/,/, /g')"
  printf '    tcp dport %s drop\n' "$PORT"
  printf '  }\n}\n'
}

# $1=置くファイル $2=権限。標準入力の内容を、管理者の権限で置く。内容が同じなら書き直さない。書いたらSYNC_CHANGEDを1にする
root_put() {
  _new=$(mktemp)
  TMP_FILES="$TMP_FILES $_new"
  cat >"$_new"
  cmp -s "$_new" "$1" && return 0
  { run_priv mkdir -p "$(dirname "$1")" && run_priv cp "$_new" "$1" && run_priv chmod "$2" "$1"; } </dev/null ||
    die "$1 を書き込めませんでした。"
  SYNC_CHANGED=1
}

install_firewall() {
  step '待ち受けの接続元の制限'
  if [ "$NFT_PLAN" -eq 1 ]; then
    ask INSTALL_NFTABLES '待ち受けの接続元を制限するため、nftablesを導入します。よいですか？（yes / no）' yes yesno
    [ "$A_INSTALL_NFTABLES" = yes ] || stop_here 'nftablesがないと、接続元を制限できません。復号した放送をLANのほかの機器が受信できてしまうため、用意しません。'
    { apt_run update -q >/dev/null && apt_run install -y nftables >/dev/null; } || die 'nftablesを導入できませんでした。'
  fi
  SYNC_CHANGED=0
  _rules=$(firewall_rules)
  root_put "$FW_FILE" 644 <<EOF_FW
$_rules
EOF_FW
  root_put "$FW_UNIT" 644 <<EOF_FWUNIT
# チューナーPCのインストーラーが生成しました。手動で編集しないでください。
[Unit]
Description=Mirune tuner firewall
Wants=network-pre.target
Before=network-pre.target docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/mirune-tuner/firewall.nft
ExecStop=/usr/sbin/nft delete table inet $FW_TABLE

[Install]
WantedBy=multi-user.target
EOF_FWUNIT
  if [ "$SYNC_CHANGED" -eq 0 ] && systemctl is-enabled "$FW_NAME" >/dev/null 2>&1 </dev/null; then
    say "  配置済みです（接続できるアドレス：$A_MIRUNE_SERVER）。"
    return 0
  fi
  { run_priv systemctl daemon-reload && run_priv systemctl enable "$FW_NAME" && run_priv nft -f "$FW_FILE"; } </dev/null ||
    die '接続元の制限を有効にできませんでした。上の表示で原因を確認してください。'
  say "  接続できるのは、次のアドレスのみです：$A_MIRUNE_SERVER"
}

remove_firewall() {
  [ -f "$FW_UNIT" ] || [ -f "$FW_FILE" ] || return 0
  run_priv systemctl disable "$FW_NAME" </dev/null || warn "$FW_NAME を無効にできませんでした。"
  ! command -v nft >/dev/null 2>&1 || run_priv nft delete table inet "$FW_TABLE" </dev/null 2>/dev/null || true
  run_priv rm -rf "$FW_UNIT" "$(dirname "$FW_FILE")"
  run_priv systemctl daemon-reload </dev/null || warn 'systemdの設定を読み込み直せませんでした。再起動すると反映されます。'
}

start_receiver() {
  step '起動と動作確認'
  write_version_file
  compose up -d mirakc || die '起動できませんでした。上の表示で原因を確認してください。'
  STOPPED=0
  # 起動してから設定を置く。設定がなければ待ち、あれば reload で反映する
  _lnb=0
  [ "$A_LNB_POWER" != yes ] || _lnb=1
  _dec=0
  [ "$USE_CARD" != yes ] || _dec=1
  compose run --rm --no-deps -T -v "$DEPLOY_DIR/tuner-pc/config.sh:/config.sh:ro" -e "TUNER_PC_LNB=$_lnb" -e "TUNER_PC_DECODE=$_dec" \
    --entrypoint sh mirakc /config.sh || die '受信の設定を作成できませんでした。'
}

# $1=APIのパス
api() {
  curl -fsS --max-time 5 "http://127.0.0.1:$PORT$1" 2>/dev/null </dev/null
}

# $1=期限（epoch秒） $2以降=条件。条件が成り立つまで待つ
wait_until() {
  _until=$1
  shift
  while ! "$@"; do
    [ "$(date +%s)" -lt "$_until" ] || return 1
    sleep 3
  done
}

config_applied() { [ ! -f "$MIRAKC_DIR/next/config.yml" ]; }
api_up() { api /api/version >/dev/null; }
tuners_match() { [ "$(api /api/tuners | grep -o '"index":' | wc -l | tr -d ' ')" = "$TUNER_COUNT" ]; }
has_services() { api /api/services | grep -q '"serviceId"'; }

verify() {
  end=$(($(date +%s) + ${INSTALL_HEALTH_WAIT:-180}))
  { wait_until "$end" config_applied && [ -f "$MIRAKC_DIR/current/config.yml" ] && wait_until "$end" api_up; } ||
    die '受信の仕組みが応答しません。docker logs mirune-tuner-mirakc-1 で原因を確認してください。'
  wait_until "$end" tuners_match || warn "受信の仕組みのチューナーの数が、見つかった数（${TUNER_COUNT}本）と一致しません。"
  wait_until "$end" has_services || warn '受信の仕組みに、局がまだ表示されません。しばらくしてから、Miruneの画面で確認してください。'
  # 地デジ（なければBS）の最初の局を10秒受信する
  path=$(awk '$1 == "type:" { t = $2 } $1 == "channel:" { gsub(/"/, "", $2); print t "/" $2; exit }' "$MIRAKC_DIR/current/config.yml")
  if [ "$USE_CARD" = no ]; then
    size=$(curl -s --max-time 10 -o /dev/null -w '%{size_download}' "http://127.0.0.1:$PORT/api/channels/$path/stream?decode=0" 2>/dev/null </dev/null || true)
    case "$size" in
      '' | 0) warn '放送を受信できませんでした。アンテナ線の接続を確認してください。' ;;
      *) pass '放送を受信できました' ;;
    esac
    return 0
  fi
  _ts=$(mktemp)
  TMP_FILES="$TMP_FILES $_ts"
  curl -s --max-time 10 -o "$_ts" "http://127.0.0.1:$PORT/api/channels/$path/stream?decode=1" 2>/dev/null </dev/null || true
  # shellcheck disable=SC2046 # 「数 暗号のまま」を2つに分ける
  set -- $(scrambled_packets "$_ts")
  if [ "$1" -eq 0 ]; then
    warn '放送を受信できませんでした。アンテナ線の接続を確認してください。'
  elif [ $(($2 * 100)) -gt "$1" ]; then
    warn '放送の暗号を解除できませんでした。B-CASカードがカードリーダーに挿入されているか確認してください。'
  else
    pass '放送を受信し、暗号を解除できました'
  fi
}

# $1=MPEG-TSのファイル。先頭の5000パケットのうち、映像と音声などを運ぶもの（表のPID 0x0000〜0x002Fとヌルパケットを除く）の数と、
# そのうち暗号のまま（transport_scrambling_controlが0以外）の数を「数 暗号のまま」で出す（packages/sharedのcountScrambledPacketsと同じ数え方）
scrambled_packets() {
  head -c 940000 "$1" | od -An -v -tu1 | awk '
    { for (f = 1; f <= NF; f++) { pos = i % 188; i++
        if (pos == 0) { sync = $f } else if (pos == 1) { b1 = $f } else if (pos == 2) { b2 = $f }
        else if (pos == 3 && sync == 71) {
          pid = (b1 % 32) * 256 + b2
          if (pid >= 48 && pid != 8191) { n++; if (int($f / 64) > 0) s++ }
        } } }
    END { printf "%d %d\n", n, s }'
}

guide() {
  address=$(lan_address || true)
  stations=''
  for k in gr:地デジ bs:BS cs:CS; do
    n=$(sed -n "s/^${k%:*}=//p" "$ISDB_DIR/scan-result" 2>/dev/null | head -n 1)
    [ "${n:-0}" = 0 ] || stations="$stations${stations:+、}${k#*:}$n"
  done
  say ''
  say 'チューナーPCの用意が完了しました。'
  say "アドレス：http://${address:-<このマシンのアドレス>}:$PORT"
  say "見つかったチューナー：${TUNER_COUNT}本　受信できる局：$stations"
  if [ "$USE_CARD" = yes ]; then
    say "このチューナーPCで暗号を解除して送信します。接続できるのは、次のアドレスのみです：$A_MIRUNE_SERVER"
  else
    say 'このチューナーPCは暗号を解除しません。Miruneに登録しても録画できません。'
  fi
  say ''
  if [ -n "$SAVED" ]; then
    # 再実行（前の答えがある）。Miruneにはもう登録してあるはずなので、追加の手順ではなく、確かめの手順を出す
    say 'Miruneに登録済みのときは、再度追加する必要はありません。次の手順で、Miruneの画面で確認します。'
    say ''
    say '  1. 設定の「マシンとチューナー」で、このマシンの「チューナーを検出」を選択します（全録は停止しません）。'
    say '  2. 復号する場所が「自動で判定する」のときは、判定の結果が「チューナーのあるマシンで復号できます」になることを確認します。'
    say ''
    say 'まだ登録していないときは、設定の「マシンとチューナー」で、マシンを追加し、上のアドレスを入力します。'
  else
    say '次に、Miruneの画面で登録します。'
    say ''
    say '  1. 設定の「マシンとチューナー」（初期設定の途中なら手順2）で、マシンを追加し、上のアドレスを入力します。'
    say '  2. 「チューナーを検出」を選択し、チューナーごとに用途を選択して保存します。'
    say '  3. 局を取り込みます。'
  fi
  if [ -n "$address" ] && ipv4_lines | grep -F " $address/" | grep -qw dynamic; then
    say ''
    say 'アドレスをDHCPで割り当てています。ルーターの設定で、このアドレスを固定してください。アドレスが変わると、全録が停止します。'
  fi
}

# --- 4. Proxmoxのホストの段（docs/design/tuner-pc-setup.md §4） -----------------------------------------

# コンテナに渡せるデバイス（PT系のchardevは対象外。仮想マシンにパススルーして使用する）
chardev_nodes() {
  detect_tuner_nodes | awk '$1 !~ /pt[13]video/ { print $1 }' | sort -V
}

# カードリーダー（USBのインターフェースのクラス0b）を、USBの受け渡し（usbN: host=…）で渡している仮想マシンの番号を空白区切りで出す。
# 受け渡しは「ベンダーID:プロダクトID」か「バス-ポート」で書かれる。仮想マシンが使っている間、LXCの中からはカードを読めない
# （docs/design/tuner-pc-decode.md §10.1）
card_reader_vms() {
  _qdir=$(fs_path /etc/pve/qemu-server)
  _usbdir=$(sys_path /sys/bus/usb/devices)
  [ -d "$_qdir" ] && [ -d "$_usbdir" ] || return 0
  _keys=''
  for _f in "$_usbdir"/*/bInterfaceClass; do
    [ -f "$_f" ] || continue
    case "$(cat "$_f" 2>/dev/null </dev/null || true)" in 0b | 0B) ;; *) continue ;; esac
    _port=$(basename "$(dirname "$_f")")
    _port=${_port%%:*}
    _keys="$_keys $_port"
    _vid=$(cat "$_usbdir/$_port/idVendor" 2>/dev/null </dev/null || true)
    _pid=$(cat "$_usbdir/$_port/idProduct" 2>/dev/null </dev/null || true)
    [ -z "$_vid" ] || [ -z "$_pid" ] || _keys="$_keys $_vid:$_pid"
  done
  [ -n "$_keys" ] || return 0
  for _c in "$_qdir"/*.conf; do
    [ -f "$_c" ] || continue
    # スナップショットの節（[名前]）より前の、今の設定だけを見る
    awk -v keys="$_keys" '
      /^\[/ { exit }
      /^usb[0-9]+:/ {
        v = $0; sub(/^usb[0-9]+:[ \t]*/, "", v); n = split(v, kv, ",")
        for (i = 1; i <= n; i++) if (kv[i] ~ /^host=/) {
          h = tolower(substr(kv[i], 6)); m = split(keys, k, " ")
          for (j = 1; j <= m; j++) if (h == tolower(k[j])) { found = 1 }
        }
      }
      END { exit found ? 0 : 1 }' "$_c" </dev/null && basename "$_c" .conf
  done | sort -n | tr '\n' ' ' | sed 's/ $//'
}

# ホストに接続したカードリーダー。LXCに渡して、LXCの中で復号する（USE_CARDをyesかnoにする）
check_host_card_reader() {
  USE_CARD=yes
  if [ "$(norm_yesno "$(kv_get "$PRESETS" CARD_READER)" || true)" = no ]; then
    USE_CARD=no
    warn 'カードリーダーを使用せずに用意します。このチューナーPCは復号しないため、Miruneに登録しても録画できません。'
  elif detect_card_reader && _vms=$(card_reader_vms) && [ -n "$_vms" ]; then
    fail "B-CASのカードリーダーを、仮想マシン（番号：$_vms）に渡しています。仮想マシンが使用している間は、このチューナーPCで復号できません。" \
      "仮想マシンのUSBの受け渡しを外してから、もう一度実行してください（qm config <仮想マシンの番号> で、カードリーダーを渡している usbN を確認し、qm set <仮想マシンの番号> --delete usbN）。カードリーダーなしで進めるときは --set CARD_READER=no。"
  elif detect_card_reader; then
    pass 'B-CASのカードリーダーがあります（コンテナに渡して、コンテナの中で復号します）'
    ! host_pcscd_active ||
      warn 'このホストでpcscd（カードリーダーを使用するサービス）が動作しています。コンテナの中の受信の仕組みとカードリーダーを取り合うため、停止してください（systemctl disable --now pcscd.socket pcscd.service）。'
  else
    fail 'B-CASのカードリーダーが見つかりません。' 'このホストにカードリーダーを接続してから、もう一度実行してください（カードリーダーなしで進めるときは --set CARD_READER=no）。仮想マシンにカードリーダーを渡しているときは、先に外してください。'
  fi
}

check_host_prerequisites() {
  step '前提の確認'
  [ "$(id -u)" -eq 0 ] || stop_here 'Proxmoxのホストでは、rootで実行してください。'
  detect_devices
  TUNER_PLAN=''
  DET_TUNER_HW=$(detect_tuner_hw | grep '|px4_drv' | sort -u || true)
  if [ -n "$DET_TUNER_HW" ]; then
    report_tuner_hw
    TUNER_PLAN=$(tuner_drivers_needed "$DET_TUNER_HW")
  fi
  check_host_card_reader
  if [ -n "$(chardev_nodes)" ]; then
    pass 'チューナーのデバイスがあります'
  elif [ -z "$TUNER_PLAN" ]; then
    if [ "$DET_DVB" = yes ] || detect_tuner_hw | grep -q '|earth_pt'; then
      fail 'PT1・PT2・PT3は、コンテナに渡せません。' '仮想マシンにPCIeでパススルーして使用してください。'
    else
      fail 'チューナーが見つかりません。' 'チューナーの接続を確認してください。'
    fi
  fi
}

# $1=鍵。状態ファイルの値
host_get() {
  sed -n "s/^$1=//p" "$HOST_FILE" 2>/dev/null | head -n 1
}

host_save() {
  mkdir -p "$MIRUNE_TUNER_DATA_DIR"
  printf 'CTID=%s\nDEVS=%s\n' "$CTID" "$DEVS" >"$HOST_FILE"
}

# $1=pct configの出力の鍵
ct_value() {
  printf '%s\n' "$CT_CONF" | sed -n "s/^$1: *//p" | head -n 1
}

# 読み取った設定（CT_CONF）が、ホスト名とタグの一致するコンテナのものなら成功
own_container() {
  [ "$(ct_value hostname)" = "$CT_NAME" ] && ct_value tags | tr ';, ' '\n\n\n' | grep -qx "$CT_NAME"
}

# 前に作成したコンテナを調べる。番号、ホスト名、タグの3つが一致するもののみを操作する
find_container() {
  CTID=$(host_get CTID)
  DEVS=$(host_get DEVS)
  if [ -z "$CTID" ] || ! CT_CONF=$(pct config "$CTID" 2>/dev/null </dev/null); then
    CTID=''
    DEVS=''
    return 0
  fi
  own_container ||
    stop_here "番号$CTID のコンテナは、ホスト名かタグが $CT_NAME ではないため、操作しません。このコンテナを使用しないときは、$HOST_FILE を削除して、もう一度実行してください。"
}

# $1=pvesmの--contentの値。使用できるストレージを「名前 種類 空き(KiB)」で出す
storages() {
  pvesm status --content "$1" 2>/dev/null </dev/null | awk 'NR > 1 && $3 == "active" { print $1, $2, $6 }'
}

ask_container() {
  step 'コンテナ（LXC）の設定'
  _next=$(pvesh get /cluster/nextid 2>/dev/null </dev/null | tr -d '"')
  while :; do
    ask CT_ID 'コンテナの番号' "$_next" number
    ! pvesh get /cluster/nextid --vmid "$A_CT_ID" >/dev/null 2>&1 </dev/null || break
    { [ "$PROMPT" -eq 1 ] && [ -z "$(kv_get "$PRESETS" CT_ID)" ]; } ||
      die "番号$A_CT_ID は使用できません。--set CT_ID=空いている番号 で指定してください。"
    say "  番号$A_CT_ID は使用できません。"
  done

  _list=$(storages rootdir)
  [ -n "$_list" ] || stop_here 'コンテナのディスクを配置できるストレージがありません。Proxmoxの画面で、コンテナを配置できるストレージを用意してください。'
  say 'コンテナのディスクを配置できるストレージ：'
  # パイプの中のsayは画面（whiptail）に残らないので、ヒアドキュメントで読む
  while read -r _n _t _a; do say "  $_n（$_t、空き$(human_bytes "$((_a * 1024))")）"; done <<EOF_STORAGES
$_list
EOF_STORAGES
  _def=$(printf '%s\n' "$_list" | awk '$1 == "local-lvm" { print $1 }')
  [ -n "$_def" ] || _def=$(printf '%s\n' "$_list" | sort -k3 -n -r | head -n 1 | awk '{ print $1 }')
  ask CT_STORAGE 'コンテナのディスクを配置するストレージ' "$_def" "choice:$(printf '%s\n' "$_list" | awk '{ print $1 }' | paste -sd/ -)"

  _br=$(ip -o link show type bridge 2>/dev/null </dev/null | awk -F': ' '{ sub(/@.*/, "", $2); if ($2 !~ /^(fwbr|docker|br-)/) print $2 }')
  [ -n "$_br" ] || stop_here 'ネットワークのブリッジが見つかりません。'
  _def=$(printf '%s\n' "$_br" | grep -x vmbr0 || printf '%s\n' "$_br" | head -n 1)
  _prompt=$PROMPT
  [ "$(printf '%s\n' "$_br" | wc -l)" -ge 2 ] || PROMPT=0
  ask CT_BRIDGE 'コンテナを接続するネットワークのブリッジ' "$_def" "choice:$(printf '%s\n' "$_br" | paste -sd/ -)"
  PROMPT=$_prompt

  ask CT_ADDRESS 'コンテナのアドレス（dhcp、または192.0.2.20/24の形）' dhcp ctaddr
  [ "$A_CT_ADDRESS" = dhcp ] || ask CT_GATEWAY 'ゲートウェイのアドレス' '' ipv4

  # IPv6のDNSサーバーのみがLXCに引き継がれると、名前を解決できないので、IPv4のものを指定する
  _ns=$(awk '$1 == "nameserver" && $2 ~ /^[0-9.]+$/ && $2 !~ /^127\./ { print $2; exit }' "$(fs_path /etc/resolv.conf)" 2>/dev/null || true)
  [ -n "$_ns$(kv_get "$PRESETS" CT_NAMESERVER)" ] ||
    stop_here 'このホストに、IPv4のDNSサーバーの設定がありません。--set CT_NAMESERVER=アドレス で指定してください。'
  _prompt=$PROMPT
  PROMPT=0
  ask CT_NAMESERVER 'コンテナのDNSサーバー' "$_ns" ipv4
  PROMPT=$_prompt
  A_CT_VLAN=$(kv_get "$PRESETS" CT_VLAN)
  [ -z "$A_CT_VLAN" ] || validate_answer number "$A_CT_VLAN" || die "CT_VLANの指定が正しくありません（$A_CT_VLAN）。"
}

# 最新のDebian 13のテンプレートと、置き場をTMPLとTMPL_STORAGEに入れる
find_template() {
  TMPL_STORAGE=$(storages vztmpl | awk '{ print $1; exit }')
  [ -n "$TMPL_STORAGE" ] || stop_here 'コンテナのテンプレートを配置できるストレージがありません。'
  TMPL=$(pveam available --section system 2>/dev/null </dev/null |
    awk '$2 ~ /^debian-13-standard_.*_amd64\./ { print $2 }' | sort -V | tail -n 1)
  [ -n "$TMPL" ] || stop_here 'Debian 13のテンプレートが見つかりません。インターネットの接続を確認してください。'
}

# pct createの引数を組み立てて、$1に指定した関数に渡す
with_create_args() {
  _net="name=eth0,bridge=$A_CT_BRIDGE"
  if [ "$A_CT_ADDRESS" = dhcp ]; then _net="$_net,ip=dhcp"; else _net="$_net,ip=$A_CT_ADDRESS,gw=$A_CT_GATEWAY"; fi
  [ -z "$A_CT_VLAN" ] || _net="$_net,tag=$A_CT_VLAN"
  "$1" pct create "$A_CT_ID" "$TMPL_STORAGE:vztmpl/$TMPL" --hostname "$CT_NAME" --unprivileged 1 \
    --features nesting=1,keyctl=1 --memory 1024 --swap 512 --rootfs "$A_CT_STORAGE:8" \
    --net0 "$_net" --nameserver "$A_CT_NAMESERVER" --onboot 1 --tags "$CT_NAME"
}

show_command() {
  say "  $*"
}

create_container() {
  run_priv pveam update >/dev/null 2>&1 </dev/null || warn 'テンプレートの一覧を更新できませんでした。'
  find_template
  say "作成するコンテナ（LXC）：番号$A_CT_ID、ホスト名$CT_NAME、CPUはホストのすべて、メモリ1 GB、ディスク8 GB（$A_CT_STORAGE）"
  say '実行するコマンド：'
  with_create_args show_command
  ask CT_CREATE 'チューナーを動作させるコンテナ（LXC）を作成しますか？' yes yesno
  [ "$A_CT_CREATE" = yes ] || stop_here 'コンテナを作成せずに終了します。'
  step 'コンテナ（LXC）の作成'
  if ! pveam list "$TMPL_STORAGE" 2>/dev/null </dev/null | grep -qF "vztmpl/$TMPL "; then
    run_priv pveam download "$TMPL_STORAGE" "$TMPL" </dev/null || die 'テンプレートを取得できませんでした。'
  fi
  # 非特権のコンテナは、テンプレートを展開するときにumaskが効く。077のままだと/etcなどがrootのみになり、
  # root以外（aptの_aptなど）がDNSの設定を読めず、パッケージを取得できない
  (umask 022 && with_create_args run_priv) </dev/null || die 'コンテナを作成できませんでした。上の表示で原因を確認してください。'
  CTID=$A_CT_ID
  DEVS=''
  host_save
}

ct_running() {
  pct status "$CTID" 2>/dev/null </dev/null | grep -q running
}

ct_has_address() {
  pct exec "$CTID" -- ip -4 -o addr show dev eth0 scope global 2>/dev/null </dev/null | grep -q inet
}

# パッケージの取得はroot以外（aptの_apt）が行うので、root以外の利用者で名前を解決できるかを確かめる
ct_resolves() {
  pct exec "$CTID" -- su -s /bin/sh nobody -c 'getent hosts deb.debian.org' >/dev/null 2>&1 </dev/null
}

# 見つかったデバイスをdevNで渡して、起動する。自分のdevN（記録した番号とデバイスが一致するもの）のみを付け直す
pass_devices() {
  step 'チューナーのデバイスの受け渡し'
  CT_CONF=$(pct config "$CTID" </dev/null) || die 'コンテナの設定を読み取れませんでした。'
  _mine=''
  _used=' '
  _taken=' '
  for _e in $(printf '%s\n' "$CT_CONF" | sed -n 's/^dev\([0-9]*\): *\(path=\)\{0,1\}\([^,]*\).*/\1:\3/p'); do
    case " $DEVS " in
      *" $_e "*) _mine="$_mine $_e" ;;
      *) _used="$_used${_e%%:*} " _taken="$_taken${_e#*:} " ;;
    esac
  done
  _want=''
  for _p in $(chardev_nodes); do
    case "$_taken" in *" $_p "*) ;; *) _want="$_want $_p" ;; esac
  done
  _changed=0
  _devdiff=0
  # shellcheck disable=SC2086 # デバイスごとに1行にする
  [ "$(printf '%s\n' $_mine | sed 's/^[0-9]*://' | sort)" = "$(printf '%s\n' $_want | sort)" ] || _devdiff=1
  _carddiff=0
  if [ "$USE_CARD" = yes ]; then
    ct_card_passed || _carddiff=1
  elif ct_card_passed; then
    _carddiff=1
  fi
  if [ "$_devdiff" -eq 1 ] || [ "$_carddiff" -eq 1 ]; then
    _changed=1
    if ct_running; then
      ask RECREATE 'チューナーの受信を約1分中断して、設定を反映しますか？（中断している間は、このマシンの局の全録が中断します。yes / no）' yes yesno
      if [ "$A_RECREATE" = no ]; then
        warn '設定を反映せずに終了します。反映するときは、もう一度実行してください。'
        finish
      fi
    fi
  fi
  if [ "$_carddiff" -eq 1 ]; then
    if [ "$USE_CARD" = yes ]; then add_card_lines; else remove_card_lines; fi
  fi
  [ "$USE_CARD" != yes ] || install_card_rules
  if [ "$_devdiff" -eq 1 ]; then
    if [ -n "$_mine" ]; then
      _del=$(for _e in $_mine; do printf 'dev%s\n' "${_e%%:*}"; done | paste -sd, -)
      run_priv pct set "$CTID" --delete "$_del" </dev/null || die 'コンテナの設定を変更できませんでした。'
    fi
    _i=0
    _new=''
    _args=''
    for _p in $_want; do
      while printf '%s' "$_used" | grep -q " $_i "; do _i=$((_i + 1)); done
      _args="$_args --dev$_i $_p,mode=0666"
      _new="$_new $_i:$_p"
      _i=$((_i + 1))
    done
    DEVS=${_new# }
    host_save
    # shellcheck disable=SC2086 # 引数を空白で分ける
    [ -z "$_args" ] || run_priv pct set "$CTID" $_args </dev/null || die 'チューナーのデバイスをコンテナに渡せませんでした。'
  fi
  if ! ct_running; then
    run_priv pct start "$CTID" </dev/null || die 'コンテナを起動できませんでした。上の表示で原因を確認してください。'
  elif [ "$_changed" -eq 1 ]; then
    run_priv pct reboot "$CTID" </dev/null || die 'コンテナを再起動できませんでした。上の表示で原因を確認してください。'
  fi
  wait_until "$(($(date +%s) + 60))" ct_has_address ||
    die "コンテナ（番号$CTID）のアドレスを確認できませんでした。ブリッジとアドレスの指定を確認してください。"
  wait_until "$(($(date +%s) + 60))" ct_resolves ||
    die "コンテナ（番号$CTID）の中で、インターネットの名前を解決できませんでした。DNSの設定を確認してください。"
}

# LXCの設定に、カードリーダーを渡す行があれば成功
ct_card_passed() {
  grep -qxF "$CARD_LINE_CGROUP" "$PVE_LXC_DIR/$CTID.conf" 2>/dev/null &&
    grep -qxF "$CARD_LINE_MOUNT" "$PVE_LXC_DIR/$CTID.conf" 2>/dev/null
}

# LXCの設定のスナップショットの節（[名前]）より前に、カードリーダー（/dev/bus/usb）を渡す行を足す。
# /etc/pve は Proxmox のクラスタのファイルシステムなので、置き換え（mv）ではなく書き込みで変える
add_card_lines() {
  _conf=$PVE_LXC_DIR/$CTID.conf
  [ -f "$_conf" ] || die "コンテナの設定（$_conf）が見つかりません。"
  _new=$(mktemp)
  TMP_FILES="$TMP_FILES $_new"
  # 片方だけある（手で消した）ときに二重にならないよう、先に2行を外してから足す
  awk -v c="$CARD_LINE_CGROUP" -v u="$CARD_LINE_MOUNT" '
    function card() {
      print c
      print u
      done = 1
    }
    $0 == c || $0 == u { next }
    /^\[/ && !done { card() }
    { print }
    END { if (!done) card() }' "$_conf" >"$_new"
  cat "$_new" >"$_conf" || die 'カードリーダーをコンテナに渡せませんでした。'
  say '  カードリーダー（/dev/bus/usb）をコンテナに渡します。'
}

# 足した2行と、印の行を削除する（2行は中身で見分ける。同じ中身の行を手で書いていても消える）
remove_card_lines() {
  _conf=$PVE_LXC_DIR/$CTID.conf
  [ -f "$_conf" ] || return 0
  grep -qxF -e "$CARD_LINE_CGROUP" -e "$CARD_LINE_MOUNT" -e "$CARD_MARK_OLD" "$_conf" 2>/dev/null ||
    grep -qF "$CARD_MARK_OLD_ENCODED" "$_conf" 2>/dev/null || return 0
  _new=$(mktemp)
  TMP_FILES="$TMP_FILES $_new"
  awk -v c="$CARD_LINE_CGROUP" -v u="$CARD_LINE_MOUNT" -v m="$CARD_MARK_OLD" -v e="$CARD_MARK_OLD_ENCODED" '
    $0 == c || $0 == u || $0 == m || index($0, e) == 1 { next }
    { print }' "$_conf" >"$_new"
  cat "$_new" >"$_conf" || warn "コンテナの設定（$_conf）から、カードリーダーを渡す行を削除できませんでした。"
}

# 非特権のコンテナの中から、カードリーダーのUSBのデバイスを使用できるようにする（ほかのUSBの機器の権限は変えない）
install_card_rules() {
  SYNC_CHANGED=0
  put_file "$CARD_RULES" 644 <<'EOF_CARD'
# チューナーPCのインストーラーが生成しました。手動で編集しないでください。
# B-CASのカードリーダー（USBのインターフェースのクラス0b）を、非特権のコンテナの中から使用できるようにします（docs/design/tuner-pc-decode.md §3.2）
ACTION=="add|change|bind", SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", IMPORT{builtin}="usb_id", ENV{ID_USB_INTERFACES}=="*:0b????:*", MODE="0666"
EOF_CARD
  [ "$SYNC_CHANGED" -eq 1 ] || return 0
  { run_priv udevadm control --reload && run_priv udevadm trigger --subsystem-match=usb --action=change; } </dev/null ||
    warn 'udevの規則を再読み込みできませんでした。カードリーダーを再接続するか、ホストを再起動すると反映されます。'
}

# $1=置くファイル $2=権限。標準入力の内容を置く。内容が同じなら書き直さない。書いたらSYNC_CHANGEDを1にする
put_file() {
  _new=$(mktemp)
  TMP_FILES="$TMP_FILES $_new"
  cat >"$_new"
  cmp -s "$_new" "$1" && return 0
  mkdir -p "$(dirname "$1")"
  cp "$_new" "$1"
  chmod "$2" "$1"
  SYNC_CHANGED=1
}

# チューナーのデバイスの追加の通知で、サービスを開始するudevの規則
sync_rules() {
  echo '# チューナーPCのインストーラーが生成しました。手動で編集しないでください。'
  for _e in $DEVS; do
    _p=${_e#*:}
    printf 'ACTION=="add", KERNEL=="%s", TAG+="systemd", ENV{SYSTEMD_WANTS}+="%s"\n' "${_p##*/}" "$SYNC_NAME"
  done
}

install_sync_service() {
  step '起動のときにコンテナを起動する仕組みの配置'
  SYNC_CHANGED=0
  put_file "$SYNC_DIR/host-sync.sh" 755 <"$DEPLOY_DIR/tuner-pc/host-sync.sh"
  # udevの通知が続けて届いても失敗しないように、開始の回数の制限を外す
  put_file "$SYNC_UNIT" 644 <<EOF_UNIT
# チューナーPCのインストーラーが生成しました。手動で編集しないでください。
[Unit]
Description=Mirune tuner container sync
After=pve-guests.service
StartLimitIntervalSec=0

[Service]
Type=oneshot
ExecStart=/bin/sh /usr/local/lib/mirune-tuner/host-sync.sh

[Install]
WantedBy=multi-user.target
EOF_UNIT
  _rules=$(sync_rules)
  put_file "$SYNC_RULES" 644 <<EOF_RULES
$_rules
EOF_RULES
  if [ "$SYNC_CHANGED" -eq 0 ] && systemctl is-enabled "$SYNC_NAME" >/dev/null 2>&1 </dev/null; then
    say '  配置済みです。'
    return 0
  fi
  { run_priv systemctl daemon-reload && run_priv systemctl enable "$SYNC_NAME" && run_priv udevadm control --reload; } </dev/null ||
    die '起動のときにコンテナを起動する仕組みを有効にできませんでした。上の表示で原因を確認してください。'
}

# 受信の段に必要なファイルをコンテナに渡して、その中で実行する
run_in_container() {
  step 'コンテナの中での用意'
  _tar=$(mktemp)
  _ans=$(mktemp)
  TMP_FILES="$TMP_FILES $_tar $_ans"
  # バージョンと指紋を求めるupdate/lib.shと、バージョンの元（package.json、deploy/RELEASE）も渡す
  _files='deploy/mirakc deploy/tuner-pc deploy/install/tuner-pc.sh deploy/install/lib.sh'
  for _f in deploy/update/lib.sh package.json deploy/RELEASE; do
    [ ! -f "$DEPLOY_DIR/../$_f" ] || _files="$_files $_f"
  done
  # shellcheck disable=SC2086 # ファイルごとに分ける
  tar -C "$DEPLOY_DIR/.." -cf "$_tar" --exclude compose.local.yml $_files || die 'コンテナに渡すファイルをまとめられませんでした。'
  printf '%s' "$PRESETS" >"$_ans"
  { pct push "$CTID" "$_tar" /tmp/mirune-tuner.tar &&
    pct exec "$CTID" -- sh -c "mkdir -p $CT_DIR && tar --no-same-owner -xf /tmp/mirune-tuner.tar -C $CT_DIR" &&
    pct push "$CTID" "$_ans" /tmp/mirune-tuner.answers; } </dev/null || die 'コンテナにファイルを渡せませんでした。'
  set -- --answers /tmp/mirune-tuner.answers
  [ "$YES" -eq 0 ] || set -- "$@" --yes
  [ "$RESCAN" -eq 0 ] || set -- "$@" --rescan
  [ "$TEXT_ONLY" -eq 0 ] || set -- "$@" --text
  tui_flush
  flush_log
  # 給電、局の検出、作り直しの質問は、コンテナの中の状態で決まるので、コンテナの中で表示する
  rc=0
  pct exec "$CTID" -- sh "$CT_DIR/deploy/install/tuner-pc.sh" "$@" || rc=$?
  case "$rc" in
    0) ;;
    2)
      # 確認が必要な点は、コンテナの中の表示に出ている
      if [ "$WARNINGS" -eq 0 ]; then
        FINISHED=1
        exit 2
      fi
      ;;
    *) stop_here "コンテナ（番号$CTID）の中で停止しました。上の表示で原因を確認してください。" ;;
  esac
}

proxmox_main() {
  check_host_prerequisites
  tui_flush
  if [ "$FAIL_COUNT" -gt 0 ]; then
    FINISHED=1
    exit 1
  fi
  find_container
  if [ "$CHECK_ONLY" -eq 1 ]; then
    say '--checkのため、ここで終了します。何も変更していません。'
    finish
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    say ''
    say '--dry-runのため、何も変更しません。実行すると、次のことを行います：'
    [ -z "$TUNER_PLAN" ] || say "  チューナーのドライバー（$TUNER_PLAN）の導入"
    if [ -z "$CTID" ]; then
      PROMPT=0
      ask_container
      find_template
      say '  テンプレートの取得と、コンテナ（LXC）の作成：'
      with_create_args show_command
    fi
    say '  チューナーのデバイスをコンテナに渡して、起動'
    [ "$USE_CARD" != yes ] || say "  カードリーダー（/dev/bus/usb）をコンテナに渡す行の追加と、udevの規則（$CARD_RULES）の配置"
    say '  起動のときにコンテナを起動する仕組み（systemdのサービスとudevの規則）の配置'
    say '  コンテナの中で、Dockerの導入、局の検出、設定の作成、起動'
    finish
  fi
  install_drivers
  # ホストでの更新（self-update.sh --tuner-pc）のために、取得元はホストに記録する
  ask_release_source
  [ -n "$(chardev_nodes)" ] || stop_here 'チューナーのデバイスが見つかりません。再起動してから、もう一度実行してください。'
  if [ -z "$CTID" ]; then
    ask_container
    create_container
  fi
  pass_devices
  install_sync_service
  run_in_container
  finish
}

# --- 5. 削除（docs/design/tuner-pc-setup.md §9） -------------------------------------------------------

# --checkと--dry-runは、削除するものを表示した時点で終了する
uninstall_stop_if_dry() {
  if [ "$CHECK_ONLY" -eq 1 ]; then
    say '--checkのため、ここで終了します。何も変更していません。'
    finish
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    say '--dry-runのため、何も変更しません。'
    finish
  fi
}

remove_sync_service() {
  if [ -f "$SYNC_UNIT" ]; then
    run_priv systemctl disable --now "$SYNC_NAME" </dev/null || warn "$SYNC_NAME を停止できませんでした。"
  fi
  run_priv rm -rf "$SYNC_UNIT" "$SYNC_RULES" "$SYNC_DIR"
  { run_priv systemctl daemon-reload && run_priv udevadm control --reload; } </dev/null ||
    warn 'systemdとudevの設定を読み込み直せませんでした。再起動すると反映されます。'
}

uninstall_proxmox() {
  [ "$(id -u)" -eq 0 ] || stop_here 'Proxmoxのホストでは、rootで実行してください。'
  step '削除するものの確認'
  _own=0
  CTID=$(host_get CTID)
  if [ -n "$CTID" ] && CT_CONF=$(pct config "$CTID" 2>/dev/null </dev/null); then
    if own_container; then
      _own=1
      say "  コンテナ（LXC）：番号$CTID、ホスト名$CT_NAME（削除するかを質問します）"
    else
      warn "番号$CTID のコンテナは、ホスト名かタグが $CT_NAME ではないため、削除しません。"
    fi
  fi
  say '  起動のときにコンテナを起動する仕組み（systemdのサービスとudevの規則）'
  [ ! -f "$CARD_RULES" ] || say "  カードリーダーのudevの規則（$CARD_RULES）"
  say "  $MIRUNE_TUNER_DATA_DIR（コンテナを残すときは残します）"
  uninstall_stop_if_dry
  A_CT_DESTROY=no
  [ "$_own" -eq 0 ] ||
    ask CT_DESTROY "コンテナ（LXC）番号$CTID（ホスト名$CT_NAME）を削除しますか？（yes / no）" yes yesno
  step '削除'
  # 削除の途中でコンテナが起動されないように、サービスを先に削除する
  remove_sync_service
  if [ "$A_CT_DESTROY" = yes ]; then
    if ct_running; then
      run_priv pct stop "$CTID" </dev/null || die 'コンテナを停止できませんでした。'
    fi
    run_priv pct destroy "$CTID" </dev/null || die 'コンテナを削除できませんでした。上の表示で原因を確認してください。'
  fi
  if [ -f "$CARD_RULES" ]; then
    run_priv rm -f "$CARD_RULES"
    run_priv udevadm control --reload </dev/null || true
  fi
  if [ "$_own" -eq 1 ] && [ "$A_CT_DESTROY" = no ]; then
    remove_card_lines
    # 番号の記録を残すと、次の用意でこのコンテナを使用する
    say "コンテナ（番号$CTID）は残しました。起動のときの自動の復旧は行いません。"
  else
    run_priv rm -rf "$MIRUNE_TUNER_DATA_DIR"
  fi
}

uninstall_service() {
  step '削除するものの確認'
  # Miruneのマシンで誤って実行したときに、Miruneのイメージを削除しないように、チューナーPCの跡がなければ何もしない
  if [ ! -e "$LOCAL_FILE" ] && [ ! -e "$MIRUNE_TUNER_DATA_DIR" ]; then
    say 'このマシンには、削除するチューナーPCがありません。'
    finish
  fi
  say '  受信のコンテナとイメージ'
  say "  $MIRUNE_TUNER_DATA_DIR（受信の設定と、検出した局）"
  say "  $LOCAL_FILE と $STATE_DIR"
  [ ! -f "$FW_UNIT" ] || say "  待ち受けの接続元の制限（$FW_FILE と $FW_NAME）"
  uninstall_stop_if_dry
  step '削除'
  remove_firewall
  if command -v docker >/dev/null 2>&1; then
    [ -f "$LOCAL_FILE" ] || COMPOSE_FILE=$DEPLOY_DIR/tuner-pc/compose.yml
    compose down --rmi all || die '受信のコンテナを削除できませんでした。上の表示で原因を確認してください。'
  fi
  run_priv rm -rf "$MIRUNE_TUNER_DATA_DIR"
}

uninstall_main() {
  _kept='ドライバーとDocker'
  if is_proxmox_host; then
    # Dockerはコンテナの中にあるので、ホストに残るのはドライバーのみ
    _kept='ドライバー'
    uninstall_proxmox
  else
    reexec_in_docker_group "$SCRIPT_DIR/tuner-pc.sh" "$ORIG_ARGS"
    uninstall_service
  fi
  rm -rf "$LOCAL_FILE" "$STATE_DIR"
  say ''
  say "チューナーPCを削除しました。${_kept}は残っています。"
  say 'Miruneに登録しているときは、設定の「マシンとチューナー」で、このマシンを削除してください。'
  finish
}

[ "$UNINSTALL" -eq 0 ] || uninstall_main
check_environment
[ "$IS_PVE" -eq 0 ] || proxmox_main
reexec_in_docker_group "$SCRIPT_DIR/tuner-pc.sh" "$ORIG_ARGS"
check_prerequisites
tui_flush
if [ "$FAIL_COUNT" -gt 0 ]; then
  FINISHED=1
  exit 1
fi
if [ "$CHECK_ONLY" -eq 1 ]; then
  say '--checkのため、ここで終了します。何も変更していません。'
  finish
fi
if [ "$DRY_RUN" -eq 1 ]; then
  say ''
  say '--dry-runのため、何も変更しません。実行すると、次のことを行います：'
  [ -z "$TUNER_PLAN" ] || say "  チューナーのドライバー（$TUNER_PLAN）の導入"
  [ -z "$DOCKER_PLAN" ] || say '  Dockerの導入'
  [ "$DOCKER_GROUP_ADD" -eq 0 ] || say "  ユーザー（$SETUP_USER）をdockerグループに追加"
  say "  $LOCAL_FILE と $STATE_DIR の作成"
  [ "$NFT_PLAN" -eq 0 ] || say '  nftablesの導入'
  say "  待ち受けの接続元の制限（$FW_FILE と $FW_NAME）"
  say "  イメージのビルド、チューナーの確認、局の検出、$MIRAKC_DIR への設定の作成、起動"
  finish
fi

# テンプレートから作成したLXCには、curlがないことがある
if ! command -v curl >/dev/null 2>&1; then
  { apt_run update -q >/dev/null && apt_run install -y curl ca-certificates >/dev/null; } || die 'curlを導入できませんでした。'
fi
[ "$IN_CONTAINER" -eq 1 ] || install_drivers
install_docker
build_image
RUNNING=$(running_container)
list_tuners
ask_questions
component_version
ask_release_source
confirm_recreate
scan_channels
install_firewall
start_receiver
verify
printf 'LNB_POWER=%s\nMIRUNE_SERVER=%s\n' "$A_LNB_POWER" "$A_MIRUNE_SERVER" >"$STATE_DIR/answers.env"
guide
finish
