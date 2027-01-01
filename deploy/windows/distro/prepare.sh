#!/bin/sh
# Windows版のインストーラー（deploy/windows/）が、WSL2のdistroの中でrootとして呼ぶ下ごしらえ。POSIX sh。
# Windows側（lib.ps1のInvoke-DistroPrepare）が、このファイルの中身をdistroに渡して実行する。
#   prepare.sh status <ユーザー> <ラベル> <マウント先>   いまの状態を「鍵=値」の行で出す（何も変えない）
#   prepare.sh base <ユーザー>                          必要なパッケージ、ユーザー、/etc/wsl.conf
#   prepare.sh wslconf <ユーザー>                       /etc/wsl.conf だけ（baseの一部。試験用）
#   prepare.sh docker <ユーザー> [no-bridge]            Docker EngineとCompose、live-restore、dockerグループ
#   prepare.sh toolkit                                  NVIDIA Container Toolkit（ドライバはWindows側のものを使う）
#   prepare.sh disks                                    つながっているディスクの一覧（「名前|大きさ|シリアル|型式|ラベル」）
#   prepare.sh format <デバイス> <ラベル>               ディスクをext4にする（中身はすべて消える）
#   prepare.sh fstab <ラベル> <マウント先>              /etc/fstab にラベルでマウントする行を書く
#   prepare.sh slot <根> <ラベルの頭>                  追加するディスクのマウント先（根の下の diskN）とラベルを決める（何も変えない）
#   prepare.sh mount-now <マウント先> <ユーザー>        /etc/fstab の行で、再起動せずにマウントし、持ち主をMiruneの動作ユーザーにする
#   prepare.sh copy-repo <元（Linuxのパス）> <ユーザー>  リポジトリを ~/mirune に写す
#   prepare.sh windows-state <Windows側の元（Linuxのパス）> <ユーザー>   Windows側のファイルの指紋と版を、画面が読む場所に書く
#   prepare.sh windows-update <Windows側の元（Linuxのパス）> <ユーザー>  ~/mirune の deploy/windows をWindows側へ写し、記録する
#   prepare.sh sudo-on <ユーザー> / sudo-off             インストーラーの実行の間だけ、パスワードなしのsudoを許す
# 出力の最後の行が「result=ok」なら成功。止まるときは「result=error」と理由を出して1で終わる。
# 画面に出す文は利用者向け（ですます調）。設計は docs/design/windows.md §4.3。

set -eu

# WindowsのPATH（/mnt/c/...）を外す。WSLはWindowsのPATHをdistroのPATHの後ろに足すため、distroにDocker Engineが
# まだないと、Docker Desktopの`resources/bin/docker`（distroの外のDockerを呼ぶスクリプト）が見つかり、
# 「Docker Engineは入っている」と判定して導入を飛ばしてしまう。この中ではWindowsのプログラムを使わない
PATH=$(printf '%s' "$PATH" | tr ':' '\n' | grep -v '^/mnt/' | paste -sd: -)
export PATH

ROOT=${PREPARE_ROOT:-}
WSL_CONF=$ROOT/etc/wsl.conf
FSTAB=$ROOT/etc/fstab
SUDOERS=$ROOT/etc/sudoers.d/mirune-install

say() { printf '%s\n' "$*"; }
ok() {
  say 'result=ok'
  exit 0
}
fail() {
  say "エラー：$*"
  say 'result=error'
  exit 1
}

# $1=ファイル $2=節 $3=鍵 $4=値。INI形式のファイルの値を決める（ほかの行と注釈は残す）。変えたら「changed」を出す
ini_set() {
  f=$1 sec=$2 key=$3 val=$4
  [ -f "$f" ] || : >"$f"
  new=$(SEC=$sec KEY=$key VAL=$val awk '
    BEGIN { sec = ENVIRON["SEC"]; key = ENVIRON["KEY"]; val = ENVIRON["VAL"]; in_sec = 0; done = 0; seen = 0 }
    {
      line = $0
      if (line ~ /^[[:space:]]*\[/) {
        if (in_sec && !done) { print key "=" val; done = 1 }
        name = line; sub(/^[[:space:]]*\[/, "", name); sub(/\].*$/, "", name)
        in_sec = (name == sec); if (in_sec) seen = 1
        print line; next
      }
      if (in_sec && !done) {
        k = line; sub(/^[[:space:]]*/, "", k)
        if (index(k, key) == 1) {
          rest = substr(k, length(key) + 1); sub(/^[[:space:]]*/, "", rest)
          if (substr(rest, 1, 1) == "=") { print key "=" val; done = 1; next }
        }
      }
      print line
    }
    END {
      if (!done) {
        if (!seen) { if (NR > 0) print ""; print "[" sec "]" }
        print key "=" val
      }
    }' "$f")
  if [ "$new" != "$(cat "$f")" ]; then
    printf '%s\n' "$new" >"$f"
    say changed
  fi
}

# $1=ユーザー名。使える形か
valid_user() {
  case "$1" in
    '' | -* | *[!a-z0-9_-]*) return 1 ;;
  esac
  return 0
}

# $1=ラベル
valid_label() {
  case "$1" in
    '' | *[!A-Za-z0-9_-]*) return 1 ;;
  esac
  [ "${#1}" -le 16 ]
}

valid_mount_point() {
  case "$1" in
    /srv/* | /mnt/wsl/*) ;;
    *) return 1 ;;
  esac
  case "$1" in
    *[!A-Za-z0-9/._-]*) return 1 ;;
  esac
  return 0
}

# /etc/wsl.conf：systemdを有効にし（Dockerをdistroの起動と一緒に起こす）、既定のユーザーを決める。ほかの項目は残す
write_wsl_conf() {
  mkdir -p "$(dirname "$WSL_CONF")"
  c1=$(ini_set "$WSL_CONF" boot systemd true)
  c2=$(ini_set "$WSL_CONF" user default "$1")
  if [ -n "$c1$c2" ]; then say 'changed=wsl.conf'; fi
}

# Windowsのプログラム（tailscale.exeなど）をLinuxの環境から動かせるようにする。systemdを有効にすると、
# 起動の途中でbinfmt_miscがマウントし直され、WSLの登録（WSLInterop）が消えて「Exec format error」になる
# （/etc/binfmt.d はWSLでは読まれない）。起動のたびに登録し直すサービスを置き、いまも登録する
write_interop() {
  unit=$ROOT/etc/systemd/system/mirune-wsl-interop.service
  want=$(printf '%s\n' \
    '# Miruneのインストーラーが置きました。WindowsのプログラムをLinuxの環境から動かす登録（WSLInterop）を戻します' \
    '[Unit]' \
    'Description=Mirune: register WSL interop' \
    'After=proc-sys-fs-binfmt_misc.mount systemd-binfmt.service' \
    'ConditionPathExists=!/proc/sys/fs/binfmt_misc/WSLInterop' \
    '' \
    '[Service]' \
    'Type=oneshot' \
    "ExecStart=/bin/sh -c 'echo :WSLInterop:M::MZ::/init:PF > /proc/sys/fs/binfmt_misc/register'" \
    '' \
    '[Install]' \
    'WantedBy=multi-user.target')
  if [ ! -f "$unit" ] || [ "$(cat "$unit")" != "$want" ]; then
    mkdir -p "$(dirname "$unit")"
    printf '%s\n' "$want" >"$unit"
    say 'changed=interop'
  fi
  [ -z "$ROOT" ] || return 0
  systemctl daemon-reload >/dev/null 2>&1 || true
  systemctl enable mirune-wsl-interop.service >/dev/null 2>&1 || true
  if [ -w /proc/sys/fs/binfmt_misc/register ] && [ ! -e /proc/sys/fs/binfmt_misc/WSLInterop ]; then
    printf '%s\n' ':WSLInterop:M::MZ::/init:PF' >/proc/sys/fs/binfmt_misc/register 2>/dev/null || true
  fi
}

apt_install() {
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$@" </dev/null
}

cmd=${1-}
[ "$#" -eq 0 ] || shift

case "$cmd" in
  status)
    user=${1-} label=${2-} mp=${3-}
    say "systemd=$(if [ "$(cat /proc/1/comm 2>/dev/null)" = systemd ]; then echo yes; else echo no; fi)"
    say "wslconf_systemd=$(awk -F= '/^\[/{s=$0} s=="[boot]" && $1~/^[[:space:]]*systemd[[:space:]]*$/ {gsub(/[[:space:]]/,"",$2); print $2}' "$WSL_CONF" 2>/dev/null | tail -n 1)"
    say "wslconf_user=$(awk -F= '/^\[/{s=$0} s=="[user]" && $1~/^[[:space:]]*default[[:space:]]*$/ {gsub(/[[:space:]]/,"",$2); print $2}' "$WSL_CONF" 2>/dev/null | tail -n 1)"
    say "uid1000=$(getent passwd 1000 2>/dev/null | cut -d: -f1)"
    say "interop=$(if [ -e /proc/sys/fs/binfmt_misc/WSLInterop ]; then echo yes; else echo no; fi)"
    if [ -n "$user" ] && id -u "$user" >/dev/null 2>&1; then say 'user=yes'; else say 'user=no'; fi
    if command -v docker >/dev/null 2>&1; then
      say "docker=$(docker version --format '{{.Server.Version}}' 2>/dev/null || echo installed)"
      say "compose=$(docker compose version --short 2>/dev/null || true)"
      say "live_restore=$(docker info --format '{{.LiveRestoreEnabled}}' 2>/dev/null || true)"
      case "$(docker info --format '{{json .Runtimes}}' 2>/dev/null || true)" in
        *nvidia*) say 'nvidia_runtime=yes' ;;
        *) say 'nvidia_runtime=no' ;;
      esac
      if [ -n "$user" ] && id -nG "$user" 2>/dev/null | tr ' ' '\n' | grep -qx docker; then say 'docker_group=yes'; else say 'docker_group=no'; fi
      say "mirune_running=$(docker ps --filter label=com.docker.compose.project=mirune -q 2>/dev/null | awk 'NF' | wc -l | tr -d ' ')"
    else
      say 'docker='
    fi
    if command -v nvidia-ctk >/dev/null 2>&1; then say 'toolkit=yes'; else say 'toolkit=no'; fi
    if [ -n "$label" ]; then
      if grep -qE "^LABEL=${label}[[:space:]]" "$FSTAB" 2>/dev/null; then say 'fstab=yes'; else say 'fstab=no'; fi
      if blkid -L "$label" >/dev/null 2>&1; then say "label_dev=$(blkid -L "$label")"; else say 'label_dev='; fi
      # Dockerを動かす側（systemd、pid 1）から見えるか
      if [ -n "$mp" ] && nsenter -t 1 -m -- findmnt -n "$mp" >/dev/null 2>&1; then say 'mounted_system=yes'; else say 'mounted_system=no'; fi
      if [ -n "$mp" ] && findmnt -n "$mp" >/dev/null 2>&1; then say 'mounted_session=yes'; else say 'mounted_session=no'; fi
    fi
    if [ -n "$user" ]; then
      home=$(getent passwd "$user" 2>/dev/null | cut -d: -f6)
      if [ -n "$home" ] && [ -f "$home/mirune/deploy/install/install.sh" ]; then say "repo=$home/mirune"; else say 'repo='; fi
      if [ -n "$home" ] && [ -f "$home/mirune/deploy/.install-state/completed" ]; then say 'install_completed=yes'; else say 'install_completed=no'; fi
      if [ -n "$home" ] && [ -f "$home/mirune/deploy/.env" ]; then
        say "web_port=$(sed -n 's/^MIRUNE_HTTP_PORT=//p' "$home/mirune/deploy/.env" | tail -n 1)"
      fi
    fi
    ok
    ;;

  base)
    user=${1-}
    valid_user "$user" || fail "ユーザー名の形が正しくありません（$user）。英小文字・数字・_・- で指定してください。"
    missing=''
    for t in curl gpg git lsblk ss lsusb sudo; do
      command -v "$t" >/dev/null 2>&1 || missing="$missing $t"
    done
    if [ -n "$missing" ]; then
      say 'パッケージの一覧を更新しています。'
      apt-get update -q </dev/null >/dev/null || fail 'パッケージの一覧の取得に失敗しました。インターネットにつながっているか確認してください。'
      say "必要なプログラム（${missing# }）を入れています。"
      apt_install ca-certificates curl gnupg git util-linux iproute2 usbutils sudo >/dev/null ||
        fail '必要なプログラムをインストールできませんでした。'
    fi
    if ! id -u "$user" >/dev/null 2>&1; then
      say "Linuxの環境の中のユーザー（$user）を作ります。"
      useradd -m -s /bin/bash "$user" || fail "ユーザー（$user）を作成できませんでした。"
    fi
    write_wsl_conf "$user"
    write_interop
    ok
    ;;

  wslconf)
    user=${1-}
    valid_user "$user" || fail "ユーザー名の形が正しくありません（$user）。"
    write_wsl_conf "$user"
    ok
    ;;

  docker)
    user=${1-} mode=${2-}
    valid_user "$user" || fail "ユーザー名の形が正しくありません（$user）。"
    mkdir -p "$ROOT/etc/docker"
    daemon=$ROOT/etc/docker/daemon.json
    if [ ! -f "$daemon" ]; then
      if [ "$mode" = no-bridge ]; then
        # 検証用：同じWSLのVMでほかのDocker Engineが動いているとき、ネットワークの設定を取り合わない
        printf '{\n  "live-restore": true,\n  "bridge": "none",\n  "iptables": false,\n  "ip6tables": false\n}\n' >"$daemon"
      else
        printf '{\n  "live-restore": true\n}\n' >"$daemon"
      fi
      say 'Dockerの設定（live-restore）を書きました。'
    elif ! grep -q '"live-restore"[[:space:]]*:[[:space:]]*true' "$daemon"; then
      say "注意：${daemon}にlive-restoreがありません。Dockerを再起動すると全録も止まります。"
    fi
    if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
      say 'Docker EngineとComposeを入れています（Dockerの公式の配布元から）。'
      install -m 0755 -d /etc/apt/keyrings
      curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc ||
        fail 'Dockerの配布元の鍵の取得に失敗しました。'
      chmod a+r /etc/apt/keyrings/docker.asc
      # shellcheck disable=SC1091 # distroの中のos-release
      codename=$(. /etc/os-release && printf '%s' "${UBUNTU_CODENAME:-$VERSION_CODENAME}")
      printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu %s stable\n' \
        "$(dpkg --print-architecture)" "$codename" >/etc/apt/sources.list.d/docker.list
      apt-get update -q </dev/null >/dev/null || fail 'パッケージの一覧の取得に失敗しました。'
      apt_install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >/dev/null ||
        fail 'Docker Engineをインストールできませんでした。'
    fi
    systemctl enable --now docker.service >/dev/null 2>&1 || true
    if ! id -nG "$user" | tr ' ' '\n' | grep -qx docker; then
      usermod -aG docker "$user"
      say "ユーザー（$user）をdockerグループに入れました。"
    fi
    systemctl restart docker.service || fail 'Dockerを起動できませんでした（journalctl -u dockerで原因を確認してください）。'
    ok
    ;;

  toolkit)
    if ! command -v nvidia-ctk >/dev/null 2>&1; then
      say 'NVIDIA Container Toolkitを入れています（NVIDIAの公式の配布元から）。'
      curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey |
        gpg --batch --yes --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg ||
        fail 'NVIDIAの配布元の鍵の取得に失敗しました。'
      curl -fsSL https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list |
        sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' \
          >/etc/apt/sources.list.d/nvidia-container-toolkit.list || fail 'NVIDIAの配布元の一覧の取得に失敗しました。'
      apt-get update -q </dev/null >/dev/null || fail 'パッケージの一覧の取得に失敗しました。'
      apt_install nvidia-container-toolkit >/dev/null || fail 'NVIDIA Container Toolkitをインストールできませんでした。'
    fi
    case "$(docker info --format '{{json .Runtimes}}' 2>/dev/null || true)" in
      *nvidia*) ;;
      *)
        nvidia-ctk runtime configure --runtime=docker >/dev/null || fail 'DockerにNVIDIAの設定を追加できませんでした。'
        systemctl restart docker.service || fail 'Dockerを再起動できませんでした。'
        say 'DockerにNVIDIAの設定を追加しました。'
        ;;
    esac
    ok
    ;;

  disks)
    # 大きさ0（中身のないカードリーダーなど）とループデバイスは出さない
    lsblk -dn -b -P -o NAME,SIZE,SERIAL,MODEL,TYPE 2>/dev/null | while IFS= read -r line; do
      name=$(printf '%s' "$line" | sed -n 's/.*NAME="\([^"]*\)".*/\1/p')
      size=$(printf '%s' "$line" | sed -n 's/.*SIZE="\([^"]*\)".*/\1/p')
      serial=$(printf '%s' "$line" | sed -n 's/.*SERIAL="\([^"]*\)".*/\1/p')
      model=$(printf '%s' "$line" | sed -n 's/.*MODEL="\([^"]*\)".*/\1/p')
      type=$(printf '%s' "$line" | sed -n 's/.*TYPE="\([^"]*\)".*/\1/p')
      [ "$type" = disk ] || continue
      [ "${size:-0}" != 0 ] || continue
      labels=$(lsblk -n -o LABEL "/dev/$name" 2>/dev/null | awk 'NF' | paste -s -d, - || true)
      printf 'disk=%s|%s|%s|%s|%s\n' "$name" "$size" "$serial" "$model" "$labels"
    done
    ok
    ;;

  format)
    dev=${1-} label=${2-}
    case "$dev" in
      /dev/sd[a-z] | /dev/sd[a-z][a-z]) ;;
      *) fail "デバイスの形が正しくありません（$dev）。" ;;
    esac
    valid_label "$label" || fail "ラベルの形が正しくありません（$label）。"
    [ -b "$dev" ] || fail "デバイス（$dev）が見つかりません。"
    if lsblk -n -o MOUNTPOINT "$dev" 2>/dev/null | grep -q .; then
      fail "デバイス（$dev）は使われています（マウントされています）。削除しません。"
    fi
    root_dev=$(findmnt -n -o SOURCE / 2>/dev/null || true)
    case "$root_dev" in "$dev"*) fail "デバイス（$dev）はLinuxの環境のディスクです。削除しません。" ;; esac
    say "ディスク（$dev）を初期化しています（GPT、パーティション1つ）。"
    wipefs -a "$dev" >/dev/null || fail '古い印を削除できませんでした。'
    printf 'label: gpt\n,,L\n' | sfdisk --quiet "$dev" >/dev/null || fail 'パーティションを作成できませんでした。'
    partprobe "$dev" 2>/dev/null || true
    udevadm settle 2>/dev/null || sleep 2
    part=${dev}1
    [ -b "$part" ] || sleep 2
    [ -b "$part" ] || fail "パーティション（$part）が見つかりません。"
    say "ext4にしています（ラベル$label）。大きなディスクでは数分かかります。"
    mkfs.ext4 -q -F -L "$label" -m 0 "$part" </dev/null || fail 'ext4にできませんでした。'
    ok
    ;;

  fstab)
    label=${1-} mp=${2-}
    valid_label "$label" || fail "ラベルの形が正しくありません（$label）。"
    valid_mount_point "$mp" || fail "マウント先の形が正しくありません（$mp）。"
    mkdir -p "$ROOT$mp"
    if grep -qE "^LABEL=${label}[[:space:]]" "$FSTAB" 2>/dev/null; then
      say "/etc/fstab には、すでにあります。"
    else
      printf 'LABEL=%s %s ext4 defaults,nofail 0 2\n' "$label" "$mp" >>"$FSTAB"
      say 'changed=fstab'
    fi
    ok
    ;;

  slot)
    # 録画用のディスクの追加（docs/design/disk-wizard.md §9）。根（全録の録画先か変換済みの保存先）の下で、
    # /etc/fstab に書かれておらず、中身のあるディレクトリでもない最初の diskN（2から）と、使われていないラベルを出す
    base=${1-} head=${2-}
    valid_mount_point "$base" || fail "マウント先の形が正しくありません（$base）。"
    case "$base" in *..*) fail "マウント先の形が正しくありません（$base）。" ;; esac
    valid_label "${head}99" || fail "ラベルの形が正しくありません（$head）。"
    n=2
    while [ "$n" -le 99 ]; do
      mp="$base/disk$n"
      label="$head$n"
      taken=no
      if awk -v t="$mp" -v l="LABEL=$label" '$1 !~ /^#/ && ($2 == t || $1 == l) { f = 1 } END { exit !f }' "$FSTAB" 2>/dev/null; then taken=yes; fi
      if [ -d "$ROOT$mp" ] && [ -n "$(ls -A "$ROOT$mp" 2>/dev/null)" ]; then taken=yes; fi
      if [ -z "$ROOT" ] && blkid -L "$label" >/dev/null 2>&1; then taken=yes; fi
      if [ "$taken" = no ]; then
        say "slot=disk$n"
        say "label=$label"
        ok
      fi
      n=$((n + 1))
    done
    fail '空いているマウント先が見つかりません（disk2〜disk99がすべて使われています）。'
    ;;

  mount-now)
    mp=${1-} user=${2-}
    valid_mount_point "$mp" || fail "マウント先の形が正しくありません（$mp）。"
    case "$mp" in *..*) fail "マウント先の形が正しくありません（$mp）。" ;; esac
    valid_user "$user" || fail "ユーザー名の形が正しくありません（$user）。"
    awk -v t="$mp" '$1 !~ /^#/ && $2 == t { f = 1 } END { exit !f }' "$FSTAB" 2>/dev/null ||
      fail "/etc/fstab に、マウント先（$mp）の行がありません。"
    if [ -z "$ROOT" ]; then
      # Dockerを動かす側（systemd、pid 1）と、このセッションの両方でマウントする（再起動すると、どちらもfstabでマウントされる）
      nsenter -t 1 -m -- findmnt -n "$mp" >/dev/null 2>&1 || nsenter -t 1 -m -- mount "$mp" ||
        fail "マウントできませんでした（$mp）。"
      findmnt -n "$mp" >/dev/null 2>&1 || mount "$mp" 2>/dev/null || true
    fi
    home=$(getent passwd "$user" 2>/dev/null | cut -d: -f6 || true)
    [ -n "$home" ] || home=/home/$user
    env_file=$ROOT$home/mirune/deploy/.env
    uid=$(sed -n 's/^MIRUNE_UID=//p' "$env_file" 2>/dev/null | tail -n 1)
    gid=$(sed -n 's/^MIRUNE_GID=//p' "$env_file" 2>/dev/null | tail -n 1)
    case "${uid:-x}${gid:-x}" in *[!0-9]*) uid=1000 gid=1000 ;; esac
    # 中身は変えず、いちばん上のディレクトリのみ（全録と変換が書き込めるように）
    if [ -z "$ROOT" ]; then
      nsenter -t 1 -m -- chown "$uid:$gid" "$mp" || fail "持ち主を変更できませんでした（$mp）。"
    else
      chown "$uid:$gid" "$ROOT$mp" || fail "持ち主を変更できませんでした（$mp）。"
    fi
    if grep -qx 'MIRUNE_BIND_PROPAGATION=rslave' "$env_file" 2>/dev/null; then say 'propagation=yes'; else say 'propagation=no'; fi
    say "マウントしました（$mp）。"
    ok
    ;;

  copy-repo)
    src=${1-} user=${2-}
    valid_user "$user" || fail "ユーザー名の形が正しくありません（$user）。"
    case "$src" in *"'"*) fail "リポジトリの場所に ' を含めないでください（$src）。" ;; esac
    [ -f "$src/deploy/install/install.sh" ] || fail "Miruneのリポジトリが見つかりません（$src）。"
    home=$(getent passwd "$user" | cut -d: -f6)
    dest=$home/mirune
    if [ -f "$dest/deploy/install/install.sh" ]; then
      say "Linuxの環境の中のリポジトリ（$dest）は、すでにあります。そのまま使います。"
      ok
    fi
    [ ! -e "$dest" ] || fail "$dest がありますが、Miruneのリポジトリではありません。移すか削除してから、もう一度実行してください。"
    if [ -d "$src/.git" ] && command -v git >/dev/null 2>&1; then
      say "リポジトリをLinuxの環境の中（$dest）に取得しています（git clone）。"
      # Windows側の取得元をoriginにする。更新はWindows側で取り込んでから、distroの中でgit fetch --tags && git checkout <タグ>する
      su - "$user" -c "git -c core.autocrlf=false -c safe.directory='*' clone --quiet '$src' '$dest'" </dev/null ||
        fail 'リポジトリを取得できませんでした。'
    else
      say "リポジトリをLinuxの環境の中（$dest）に写しています。"
      mkdir -p "$dest"
      (cd "$src" && tar --exclude=./node_modules --exclude='./deploy/.env' --exclude='./deploy/.install-state' \
        --exclude='./deploy/.update-state' --exclude='./deploy/compose.local.yml' -cf - .) | (cd "$dest" && tar -xf -) ||
        fail 'リポジトリを写せませんでした。'
      # Windowsで取り出したファイルは行末がCRLFのことがある。シェルのスクリプトはLFにする
      find "$dest/deploy" -name '*.sh' -type f -exec sed -i 's/\r$//' {} +
      chown -R "$user:" "$dest"
    fi
    ok
    ;;

  windows-state | windows-update)
    src=${1-} user=${2-}
    valid_user "$user" || fail "ユーザー名の形が正しくありません（$user）。"
    case "$src" in *"'"*) fail "リポジトリの場所に ' を含めないでください（$src）。" ;; esac
    home=$(getent passwd "$user" | cut -d: -f6)
    repo=$home/mirune
    # この仕組みより前のバージョンの本体には、指紋を読む画面がない
    if [ ! -f "$repo/deploy/update/lib.sh" ] || ! grep -q '^paths_fingerprint()' "$repo/deploy/update/lib.sh"; then
      [ "$cmd" = windows-state ] || fail "Linuxの環境の中のMirune（$repo）が古いため、写せません。先にMiruneを更新してください。"
      ok
    fi
    # lib.shのsayなどで、この下ごしらえの定義が置き換わらないように、サブシェルで読む
    version_of() { (. "$repo/deploy/update/lib.sh" && app_version "$1") 2>/dev/null || true; }
    version=$(version_of "$src")
    if [ "$cmd" = windows-update ]; then
      from=$repo/deploy/windows to=$src/deploy/windows
      [ -f "$from/bootstrap.ps1" ] && [ -f "$to/bootstrap.ps1" ] || fail "Windows側のファイルが見つかりません（$from、$to）。"
      repo_version=$(version_of "$repo")
      newer=$( (. "$repo/deploy/update/lib.sh" && version_cmp "${version%%-*}" "${repo_version%%-*}") 2>/dev/null) || newer=0
      [ "$newer" != 1 ] || fail "Windows側のMirune（$version）が、Linuxの環境の中のMirune（$repo_version）より新しいため、写しません。先にLinuxの環境の中のMiruneを更新してください。"
      # NTFSには権限を写せないので、cpで中身のみを写す
      (cd "$from" && find . -type f) | while IFS= read -r f; do
        mkdir -p "$to/$(dirname "$f")" && cp "$from/$f" "$to/$f" || exit 1
      done || fail 'Windows側のファイルを写せませんでした。'
      # 新しいバージョンにないファイルを削除する（残ると、指紋が一致しない）
      (cd "$to" && find . -type f ! -path '*/tests/*') | while IFS= read -r f; do
        [ -f "$from/$f" ] || rm -f "$to/$f"
      done
      version=$repo_version
      say 'Windows側のファイルを写しました。'
    fi
    hash=$( (. "$repo/deploy/update/lib.sh" && paths_fingerprint "$src" deploy/windows) 2>/dev/null) || fail 'Windows側のファイルの指紋を計算できませんでした。'
    dir=$repo/deploy/windows-state
    mkdir -p "$dir" && printf 'hash=%s\nversion=%s\n' "$hash" "$version" >"$dir/host-hash" || fail "$dir に書き込めませんでした。"
    chmod 755 "$dir" && chmod 644 "$dir/host-hash"
    chown -R "$user:" "$dir" 2>/dev/null || true
    say "hash=$hash"
    say "version=$version"
    ok
    ;;

  sudo-on)
    user=${1-}
    valid_user "$user" || fail "ユーザー名の形が正しくありません（$user）。"
    mkdir -p "$ROOT/etc/sudoers.d"
    printf '# Miruneのインストーラーの実行の間のみ置く（終わると削除する）\n%s ALL=(ALL) NOPASSWD: ALL\n' "$user" >"$SUDOERS"
    chmod 0440 "$SUDOERS"
    ok
    ;;

  sudo-off)
    rm -f "$SUDOERS"
    ok
    ;;

  *)
    fail "知らない指示です：$cmd"
    ;;
esac
