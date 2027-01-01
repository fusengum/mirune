# shellcheck shell=sh
# 画面からのディスクの追加の、ホストで行う処理（docs/design/disk-wizard.md §5）。POSIX sh。
# 使い捨ての特権コンテナ（disk-run.sh）が、deploy/lib/disks.sh とこのファイルをつなげて、
# ホストのマウントの名前空間で sh -s に渡す。ホストの lsblk・wipefs・sfdisk・mkfs.ext4・mount・/etc/fstab を使用する。
#
# 引数：list | format <鍵> <用途> <入力した機種名> | mount <鍵> <用途> <ファイルシステムのUUID>
#   入力は guard（disk-task.sh）が形を確かめてから渡す。ここでも鍵と用途の形を確かめ直す。
# 環境変数（guard が deploy/.env から渡す）：
#   DISK_RING_ROOT・DISK_ARCHIVE_ROOT  用途の置き場所の根（ホストのパス）
#   DISK_UID・DISK_GID                マウント先の所有者（Miruneの動作ユーザー）
#   DISK_PROPAGATION                  置き場所のバインドの伝播（rslave のときのみフォーマット・マウントを行う）
#   DISK_TAKEN                        保存先に登録済みのホストのパス（空白区切り）。マウント先に選ばない
# 出力：途中の段階は「@step formatting」「@step mounting」の行、最後の行が結果のJSON。
#   失敗は {"failed":"<理由>","message":"…"}。理由は setupFailureReasons の disk_*（packages/shared/src/domain/setup-task.ts）
# 試験のために差し替えられる環境変数：INSTALL_FS_ROOT・INSTALL_DEV_ROOT（disks.sh）、DISK_PROC_ROOT（/proc の前置き）

set -eu

say() { printf '%s\n' "$*" >&2; }
warn() { printf '警告：%s\n' "$*" >&2; }
# disks.sh の die。途中で止まったら、理由 disk_failed の結果を出して終える
die() {
  printf 'エラー：%s\n' "$*" >&2
  emit_failed disk_failed "$*"
  exit 1
}
# 特権コンテナの中はroot。disks.sh の後に読むので、こちらの定義が使われる
run_priv() { "$@"; }
run_priv_quiet() { "$@"; }
fs_path() { printf '%s%s' "${INSTALL_FS_ROOT-}" "$1"; }
dev_path() { printf '%s%s' "${INSTALL_DEV_ROOT-}" "$1"; }
human_bytes() { printf '%s B' "$1"; }

# $1=文字列。JSONの文字列の中身にする（逆斜線と二重引用符を逃がし、制御文字を除く）
json_str() {
  printf '%s' "$1" | tr -d '\000-\037' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

# $1=理由 $2=説明
emit_failed() {
  printf '{"failed":"%s","message":"%s"}\n' "$1" "$(json_str "${2-}")"
}

# $1=理由 $2=説明。失敗を出して終える
fail() {
  emit_failed "$1" "$2"
  exit 1
}

# WSL2（Windowsの中のLinux）か。ディスクの作業はWindows側でしか行えない（docs/design/disk-wizard.md §9）
is_wsl() {
  grep -qi microsoft "${DISK_PROC_ROOT-}/proc/version" 2>/dev/null
}

# $1=用途。置き場所の根（ホストのパス）
purpose_root() {
  case "$1" in
    ring) printf '%s' "${DISK_RING_ROOT-}" ;;
    archive) printf '%s' "${DISK_ARCHIVE_ROOT-}" ;;
  esac
}

# 一覧の1行のJSON。$1=disk_candidatesの行 $2=disk_identitiesの行（なければ空）
candidate_json() {
  IFS='|' read -r _c _dev _disk _size _model _fs _uuid _kind _virt _why <<EOF2
$1
EOF2
  IFS='|' read -r _iname _key _serial _tran _ist <<EOF2
$2
EOF2
  _state=$_c
  _reason=$_why
  # 使用できない理由は、ディスクを特定できないこと、USBを先に見る（使用できるものも使用できないものにする）
  if [ "$_c" != show ] || [ -z "$_why" ]; then
    if [ -z "$2" ] || [ "$_ist" = no-id ]; then
      _state=show _reason=no-id
    elif [ "$_ist" = duplicate-id ]; then
      _state=show _reason=duplicate-id
    elif [ "$_tran" = usb ]; then
      _state=show _reason=usb
    fi
  fi
  _keyj=null
  [ -z "$_key" ] || [ "${_ist-}" = duplicate-id ] || _keyj="\"$(json_str "$_key")\""
  _reasonj=null
  [ -z "$_reason" ] || _reasonj="\"$(json_str "$_reason")\""
  _fsj=null
  [ -z "$_fs" ] || _fsj="\"$(json_str "$_fs")\""
  _uuidj=null
  [ -z "$_uuid" ] || _uuidj="\"$(json_str "$_uuid")\""
  _virtj=false
  [ "$_virt" != 1 ] || _virtj=true
  printf '{"key":%s,"device":"%s","disk":"%s","model":"%s","serial":"%s","sizeBytes":%s,"media":"%s","virtual":%s,"transport":"%s","state":"%s","reason":%s,"fsType":%s,"fsUuid":%s}' \
    "$_keyj" "$(json_str "$_dev")" "$(json_str "$_disk")" "$(json_str "$_model")" "$(json_str "${_serial-}")" "${_size:-0}" \
    "$_kind" "$_virtj" "$(json_str "${_tran-}")" "$_state" "$_reasonj" "$_fsj" "$_uuidj"
}

op_list() {
  _platform=linux
  if is_wsl; then _platform=wsl; fi
  _can=true _block=null
  if [ "$_platform" = wsl ]; then
    _can=false
  elif [ "${DISK_PROPAGATION-}" != rslave ]; then
    _can=false _block='"propagation"'
  fi
  _ids=$(disk_identities)
  _first=1
  printf '{"kind":"disk-list","platform":"%s","canMount":%s,"blockReason":%s,"disks":[' "$_platform" "$_can" "$_block"
  if [ "$_platform" = linux ]; then
    disk_candidates | while IFS= read -r _row; do
      [ -n "$_row" ] || continue
      # マウント済みのもの（使用中）は一覧に出さない（インストーラーと同じ）
      case "${_row##*|}" in mounted:*) continue ;; esac
      _disk=$(printf '%s' "$_row" | cut -d'|' -f3)
      _id=$(printf '%s\n' "$_ids" | awk -F'|' -v d="$_disk" '$1 == d { print; exit }')
      if [ "$_first" -eq 0 ]; then printf ','; fi
      _first=0
      candidate_json "$_row" "$_id"
    done
  fi
  printf ']}\n'
}

# $1=鍵。鍵に該当するディスクがちょうど1台なら、その名前をDISK_NAMEに入れる。なければ失敗（disk_not_found）。
# fail で終えるため、コマンド置換の中では呼ばない
resolve_disk() {
  _hits=$(disk_identities | awk -F'|' -v k="$1" '$2 == k && $5 == "ok" { print $1 }')
  _n=$(printf '%s' "$_hits" | awk 'NF { n++ } END { print n + 0 }')
  [ "$_n" -eq 1 ] || fail disk_not_found "鍵に該当するディスクが${_n}台です"
  _tr=$(disk_identities | awk -F'|' -v d="$_hits" '$1 == d { print $4 }')
  [ "$_tr" != usb ] || fail disk_not_found 'USBで接続したディスクです'
  DISK_NAME=$_hits
}

# $1=用途。マウントの前の確かめ（伝播・置き場所の根）。根のパスをDISK_ROOTに入れる。コマンド置換の中では呼ばない
check_root() {
  ! is_wsl || fail disk_unavailable 'WSL2ではディスクの作業を行いません'
  [ "${DISK_PROPAGATION-}" = rslave ] || fail disk_propagation '置き場所のバインドがrslaveではありません'
  _root=$(purpose_root "$1")
  case "$_root" in
    /*) ;;
    *) fail disk_root_missing "用途（$1）の置き場所の根が設定されていません" ;;
  esac
  [ -d "$_root" ] || fail disk_root_missing "$_root がありません"
  DISK_ROOT=${_root%/}
}

# $1=用途 $2=根 $3=マウント先 $4=デバイス（表示用）。所有者を変え、結果を出す
finish_mount() {
  # 根のディレクトリのみ。中のファイルの所有者は変えない（フォーマット済みのディスクの中身に触れない）
  chown "${DISK_UID:-1000}:${DISK_GID:-1000}" "$3" || warn "$3 の所有者を変更できませんでした"
  _total=$(df -P -B1 "$3" 2>/dev/null | awk 'NR == 2 { print $2 }')
  printf '{"kind":"%s","hostPath":"%s","containerPath":"/srv/mirune/%s/%s","totalBytes":%s}\n' \
    "$OP_KIND" "$(json_str "$3")" "$1" "$(basename "$3")" "${_total:-0}"
}

# $1=鍵 $2=用途 $3=入力した機種名
op_format() {
  OP_KIND=disk-format
  check_root "$2"
  _root=$DISK_ROOT
  resolve_disk "$1"
  _name=$DISK_NAME
  _row=$(disk_candidates | awk -F'|' -v d="$_name" '$3 == d { print; exit }')
  [ "$(printf '%s' "$_row" | cut -d'|' -f1)" = blank ] || fail disk_not_blank "$_name は空のディスクではありません"
  _model=$(printf '%s' "$_row" | cut -d'|' -f5)
  _expect=$_model
  [ -n "$_expect" ] || _expect=$(disk_identities | awk -F'|' -v d="$_name" '$1 == d { print $3 }')
  _a=$(printf '%s' "$_expect" | tr '[:upper:]' '[:lower:]' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
  _b=$(printf '%s' "$3" | tr '[:upper:]' '[:lower:]' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
  [ -n "$_a" ] && [ "$_a" = "$_b" ] || fail disk_confirm_mismatch '入力した機種名がディスクと一致しません'
  _sig=$(wipefs -n -i -O TYPE "$(dev_path "/dev/$_name")" 2>/dev/null </dev/null) || fail disk_not_blank "/dev/$_name の中を確認できませんでした"
  [ -z "$(printf '%s' "$_sig" | tr -d '[:space:]')" ] || fail disk_not_blank "/dev/$_name にファイルシステムかパーティションの印があります"
  _mp=$(next_mountpoint "${DISK_TAKEN-}" "$_root")
  printf '@step formatting\n'
  format_blank_disk "$_name" "mirune-$(basename "$_mp")"
  _uuid=$(blkid -p -s UUID -o value "$(dev_path "/dev/$FORMATTED_PART")" 2>/dev/null </dev/null || true)
  [ -n "$_uuid" ] || fail disk_failed "/dev/$FORMATTED_PART のUUIDを読み取れませんでした"
  printf '@step mounting\n'
  DISK_FSTAB_MARK=$FSTAB_MARK_WIZARD
  add_fstab_and_mount "/dev/$FORMATTED_PART" "$_uuid" ext4 "$_mp"
  finish_mount "$2" "$_root" "$_mp" "$FORMATTED_PART"
}

# $1=鍵 $2=用途 $3=ファイルシステムのUUID
op_mount() {
  OP_KIND=disk-mount
  check_root "$2"
  _root=$DISK_ROOT
  resolve_disk "$1"
  _name=$DISK_NAME
  _row=$(disk_candidates | awk -F'|' -v d="$_name" -v u="$3" '$3 == d && $7 == u { print; exit }')
  [ "$(printf '%s' "$_row" | cut -d'|' -f1)" = mount ] || fail disk_not_mountable 'マウントできる状態ではありません'
  _dev=$(printf '%s' "$_row" | cut -d'|' -f2)
  _fs=$(printf '%s' "$_row" | cut -d'|' -f6)
  _mp=$(next_mountpoint "${DISK_TAKEN-}" "$_root")
  printf '@step mounting\n'
  DISK_FSTAB_MARK=$FSTAB_MARK_WIZARD
  add_fstab_and_mount "/dev/$_dev" "$3" "$_fs" "$_mp"
  finish_mount "$2" "$_root" "$_mp" "$_dev"
}

DISK_OP=${1-}
case "$DISK_OP" in
  list) op_list ;;
  format | mount)
    [ "$#" -eq 4 ] || fail disk_invalid '引数の数が違います'
    case "$2" in
      wwn:* | serial:*) ;;
      *) fail disk_invalid '鍵の形が違います' ;;
    esac
    case "$2" in *[!0-9a-z._:-]*) fail disk_invalid '鍵の形が違います' ;; esac
    case "$3" in ring | archive) ;; *) fail disk_invalid '用途が違います' ;; esac
    if [ "$DISK_OP" = format ]; then op_format "$2" "$3" "$4"; else
      case "$4" in '' | *[!0-9a-f-]*) fail disk_invalid 'UUIDの形が違います' ;; esac
      op_mount "$2" "$3" "$4"
    fi
    ;;
  *) fail disk_invalid "知らない操作です（$DISK_OP）" ;;
esac
