#!/bin/sh
# IntelまたはAMDのGPUのLinuxマシンで、変換と再生の試し（docs/design/encoders.md §9）を1本のコマンドで行い、
# 結果を1つのファイル（gpu-check-result-<日時>.tar.gz）にまとめる。Miruneは要らず、Dockerだけで動く。
#   ./run.sh [--vendor intel|amd] [--node /dev/dri/renderD128] [--image <既存のイメージ>] [--out <出力先のディレクトリ>]
# 手順は deploy/gpu-check/README.md。ホスト名、IPアドレス、ユーザー名、MACアドレスは、結果に含めない（最後に伏せる）。
set -u

HERE=$(cd "$(dirname "$0")" && pwd)
VENDOR=''
NODE=''
IMAGE=''
OUT_PARENT=$(pwd)

die() {
  printf '中止：%s\n' "$1" >&2
  exit "${2:-1}"
}

usage() {
  cat <<'EOF'
使い方：./run.sh [オプション]

  --vendor intel|amd   GPUのメーカー。省略すると、見つかったGPUから決めます（IntelとAMDの両方があればIntel）
  --node <パス>        GPUのデバイス（/dev/dri/renderD128など）。省略すると、メーカーのGPUのうち最初のもの
  --image <名前>       buildせずに使う既存のイメージ（Miruneのworkerのintel・amdのイメージでもよい）
  --out <ディレクトリ> 結果のファイルを置く場所（省略すると、いまのディレクトリ）
  -h, --help           この説明を表示します
EOF
}

while [ $# -gt 0 ]; do
  case $1 in
    --vendor) VENDOR=${2-}; shift 2 ;;
    --node) NODE=${2-}; shift 2 ;;
    --image) IMAGE=${2-}; shift 2 ;;
    --out) OUT_PARENT=${2-}; shift 2 ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; die "知らないオプションです（$1）" 2 ;;
  esac
done
case $VENDOR in '' | intel | amd) ;; *) die "--vendorはintelまたはamdです（$VENDOR）" 2 ;; esac

[ "$(uname -s)" = Linux ] || die 'Linuxのマシンで実行してください。'
[ "$(uname -m)" = x86_64 ] || die "x86_64のマシンのみ対応しています（このマシンは$(uname -m)です）。"
command -v docker >/dev/null 2>&1 || die 'dockerコマンドが見つかりません。Dockerを入れてから、もう一度実行してください。'
docker info >/dev/null 2>&1 || die 'Dockerを使用できません。Dockerが動作しているか、このユーザーがdockerグループに入っているか確認してください（sudoを付けて実行してもかまいません）。'

# --- GPUの検出：/sys/class/drm/renderD*/device/vendor（0x8086がIntel、0x1002がAMD） ---
GPUS=''
for d in /sys/class/drm/renderD*; do
  [ -f "$d/device/vendor" ] || continue
  n=${d##*/}
  [ -e "/dev/dri/$n" ] || continue
  GPUS="$GPUS $n:$(cat "$d/device/vendor" 2>/dev/null)"
done

first_of() { # $1=ベンダーID
  for g in $GPUS; do
    [ "${g#*:}" = "$1" ] && { printf '%s' "${g%%:*}"; return 0; }
  done
  return 0
}

if [ -z "$VENDOR" ]; then
  if [ -n "$(first_of 0x8086)" ]; then
    VENDOR=intel
    [ -z "$(first_of 0x1002)" ] || printf 'IntelとAMDの両方のGPUが見つかりました。Intelを調べます（AMDは --vendor amd）。\n'
  elif [ -n "$(first_of 0x1002)" ]; then
    VENDOR=amd
  else
    die 'IntelまたはAMDのGPU（/dev/dri のレンダーノード）が見つかりません。GPUのドライバーが入っているか確認してください。' 3
  fi
fi
if [ -z "$NODE" ]; then
  if [ "$VENDOR" = intel ]; then n=$(first_of 0x8086); else n=$(first_of 0x1002); fi
  [ -n "$n" ] || die "$VENDORのGPUのレンダーノードが見つかりません（--nodeで指定できます）。" 3
  NODE=/dev/dri/$n
fi
[ -e "$NODE" ] || die "$NODE がありません。" 3
printf 'メーカー：%s  デバイス：%s\n' "$VENDOR" "$NODE"

# --- イメージ ---
if [ -z "$IMAGE" ]; then
  IMAGE=mirune-gpu-check:$VENDOR
  printf 'イメージを作ります（初回は数分かかります）。\n'
  docker build --target "$VENDOR" -t "$IMAGE" "$HERE" || die 'イメージを作成できませんでした。ネットワークに接続できているか確認してください。'
fi

# --- 結果の置き場 ---
STAMP=$(date +%Y%m%d-%H%M%S)
NAME=gpu-check-result-$VENDOR-$STAMP
mkdir -p "$OUT_PARENT/$NAME" || die "$OUT_PARENT に結果の置き場を作成できません。"
OUT=$(cd "$OUT_PARENT/$NAME" && pwd)

# --- このマシンの情報（機種の特定に必要なもののみ。ホスト名とIPアドレスは書かない） ---
{
  echo "# OS・カーネル・CPU・GPU"
  [ -r /etc/os-release ] && grep -E '^(PRETTY_NAME|VERSION_ID)=' /etc/os-release
  echo "kernel=$(uname -r)"
  echo "arch=$(uname -m)"
  grep -m1 'model name' /proc/cpuinfo 2>/dev/null
  grep -m1 '^MemTotal' /proc/meminfo 2>/dev/null
  echo "docker=$(docker version --format '{{.Server.Version}}' 2>/dev/null)"
  echo
  echo "# レンダーノード（ノード 名前:ベンダーID）：$GPUS"
  for d in /sys/class/drm/renderD*; do
    [ -f "$d/device/vendor" ] || continue
    echo "${d##*/}: vendor=$(cat "$d/device/vendor" 2>/dev/null) device=$(cat "$d/device/device" 2>/dev/null) driver=$(basename "$(readlink "$d/device/driver" 2>/dev/null)" 2>/dev/null)"
  done
  echo
  echo "# /dev/dri"
  ls -l /dev/dri 2>&1
  echo
  echo "# 表示用のPCIデバイス（lspci）"
  if command -v lspci >/dev/null 2>&1; then lspci -nn 2>/dev/null | grep -Ei 'vga|display|3d controller'; else echo 'lspciがありません'; fi
} >"$OUT/host.txt" 2>&1

# --- 実行 ---
OWNER="$(id -u):$(id -g)"
if [ -n "${SUDO_UID-}" ]; then OWNER="$SUDO_UID:${SUDO_GID-$SUDO_UID}"; fi
printf '確認を始めます（数分かかります）。\n'
docker run --rm --entrypoint sh --device /dev/dri --group-add video \
  -e CHECK_VENDOR="$VENDOR" -e CHECK_NODE="$NODE" -e CHECK_OWNER="$OWNER" -e OUT=/out \
  -v "$OUT:/out" -v "$HERE/inside.sh:/check/inside.sh:ro" \
  "$IMAGE" /check/inside.sh >"$OUT/console.txt" 2>&1
RC=$?
[ "$RC" -eq 0 ] || printf '注意：確認の実行が終了コード%sで終わりました。取得できた分の結果をまとめます。\n' "$RC"

# --- 個人を特定できる値を伏せる（ホスト名、ユーザー名、ホームの場所、このマシンのIPアドレス、MACアドレス） ---
esc() { printf '%s' "$1" | sed 's/[][\.*^$/|+?(){}]/\\&/g'; }
SEDS=''
add_name() { # 3文字以上で、rootなどの一般的な語でないものだけ伏せる
  [ "${#1}" -ge 3 ] || return 0
  case $1 in root | localhost | docker | user) return 0 ;; esac
  SEDS="$SEDS -e s/$(esc "$1")/<redacted>/g"
}
add_name "$(hostname 2>/dev/null)"
add_name "$(hostname -s 2>/dev/null)"
add_name "$(id -un 2>/dev/null)"
add_name "${SUDO_USER-}"
[ "${HOME-}" = /root ] || add_name "${HOME-}"
# このマシンのIPアドレス（バージョンの数字を巻き込まないよう、ここにあるものだけを伏せる）
for ip in $(hostname -I 2>/dev/null); do
  add_name "$ip"
done
# shellcheck disable=SC2086
find "$OUT" -type f | while IFS= read -r f; do
  sed -E -i $SEDS \
    -e 's/([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}/<mac>/g' "$f" 2>/dev/null
done

ARCHIVE=$OUT_PARENT/$NAME.tar.gz
tar czf "$ARCHIVE" -C "$OUT_PARENT" "$NAME" || die 'まとめのファイルを作成できませんでした。'
chown "$OWNER" "$ARCHIVE" 2>/dev/null || true

echo
if [ -f "$OUT/summary.txt" ]; then tail -n 5 "$OUT/summary.txt"; fi
echo
echo "完了しました。次のファイルを送ってください："
echo "  $ARCHIVE"
echo "中身は、同じ名前のディレクトリ（$OUT）で確認できます。"
