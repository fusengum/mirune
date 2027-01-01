# install.shが使う関数（POSIX sh）。テストからも読み込む。設計は docs/design/installer.md。
# 先に deploy/update/lib.sh（say、warn、基準の記録）を読み込むこと。このファイルはsayとwarnを、
# 実行の記録（install.log）にも残すものに差し替える。
#
# 画面に出す文字列は利用者向け（ですます調）。パスワードなどの秘密の値は、画面にもログにも出さない。
# テストのために差し替えられる環境変数：
#   INSTALL_DEV_ROOT   /dev の前置き（検出するデバイスの置き場）
#   INSTALL_SYS_ROOT   /sys の前置き（USBのインターフェースのクラス、チューナーのUSBのコントローラー、DMIを読む）
#   INSTALL_MEMINFO    /proc/meminfo の代わり
#   INSTALL_OS_RELEASE /etc/os-release の代わり
#   INSTALL_STATE_DIR  deploy/.install-state の代わり
#   INSTALL_HEALTH_WAIT画面の応答を待つ秒数（既定120）
#   INSTALL_PROC_ROOT  /proc の前置き（WSL2の印、systemdの側のマウントの一覧）
#   INSTALL_TAILSCALE_EXE  Windows（WSL2）で使うWindows側のtailscale.exe（tailscale serveを使うとき）
#   INSTALL_WSL_LIB    Windows（WSL2）のGPUの道具の置き場（既定 /usr/lib/wsl/lib）
#   INSTALL_FS_ROOT    /etc と /usr/share/keyrings の前置き（DockerとToolkitの配布元の登録、daemon.json、fstab）
#   INSTALL_DISK_BASE  録画用のディスクをマウントする場所の親（既定 /srv/mirune）
#   INSTALL_TUI        1で、端末でなくても画面のウィザード（whiptail）を使う（試験用）
#   INSTALL_PX4_DRV_SHA256  px4_drvの配布物のSHA-256の代わり（試験用。作り物の配布物に合わせる）

WARNINGS=${WARNINGS:-0}
FAIL_COUNT=0
LOG_TMP=''
LOG_KEEP=0

# 質問の鍵（--setとanswers.envで指定できるもの）
ANSWER_KEYS='RUN_USER DATA_DIR DB_DIR RING_ROOT ARCHIVE_ROOT BACKUP_ROOT ALLOW_BACKUP_SAME_DISK WORK_ROOT HLS_ROOT EXPORT_ROOT GPU LOCAL_TUNERS CARD_READER WORKER_NAME LAN_ACCESS HTTP_PORT TAILSCALE_SERVE GPU_SMOKE_TEST ASR'
# 前提を入れるかの答えの鍵（--setとanswersで指定できる。入れたあとは聞かないので、answers.envには残さない。docs/design/installer.md §14）
SETUP_KEYS='INSTALL_DOCKER INSTALL_NVIDIA_TOOLKIT INSTALL_TUNER_DRIVER FIX_DIR_OWNER MOUNT_DISKS FORMAT_DISKS STORAGE_WATCH CUSTOM_TUNER_COMMAND ASR_REMOVE_MODELS SCAN_CHANNELS RELEASE_SOURCE'
# 使わなくなった質問の鍵。前のバージョンで書いた答えのファイルや --set に残っていても、止めずに読み捨てる
RETIRED_KEYS='MANAGE_B'
# LAN越しのカードリーダーの廃止（docs/design/tuner-pc-decode.md §5）で外れた鍵。前の回答のファイルにあれば、警告して無視する
RETIRED_CARD_KEYS='CARD_REMOTE CARD_USBIP_INSTALL'

# --- 表示と記録 -------------------------------------------------------------

log_raw() {
  [ -z "$LOG_TMP" ] || printf '%s\n' "$*" >>"$LOG_TMP" 2>/dev/null || true
}

say() {
  printf '%s\n' "$*"
  log_raw "$*"
  tui_note "$*"
}

# 前提の確認の結果は、RPT_MODE=1のあいだ、種類ごとに控えて、rpt_printでまとめて表示する
RPT_MODE=0
RPT_FAIL=''
RPT_WARN=''
RPT_PLAN=''
RPT_INFO=''
RPT_PASS=''
RPT_N_FAIL=0
RPT_N_WARN=0
RPT_N_PLAN=0
RPT_N_INFO=0
RPT_N_PASS=0
RPT_US=$(printf '\037')

# $1=種類（fail / warn / plan / info / pass） $2=本文 $3=補足（任意）
rpt_add() {
  _e="$2$RPT_US${3-}
"
  case "$1" in
    fail) RPT_FAIL="$RPT_FAIL$_e" RPT_N_FAIL=$((RPT_N_FAIL + 1)) ;;
    warn) RPT_WARN="$RPT_WARN$_e" RPT_N_WARN=$((RPT_N_WARN + 1)) ;;
    plan) RPT_PLAN="$RPT_PLAN$_e" RPT_N_PLAN=$((RPT_N_PLAN + 1)) ;;
    info) RPT_INFO="$RPT_INFO$_e" RPT_N_INFO=$((RPT_N_INFO + 1)) ;;
    pass) RPT_PASS="$RPT_PASS$_e" RPT_N_PASS=$((RPT_N_PASS + 1)) ;;
  esac
}

warn() {
  if [ "$RPT_MODE" -eq 1 ]; then
    log_raw "警告：$*"
    rpt_add warn "$*"
  else
    printf '警告：%s\n' "$*"
    log_raw "警告：$*"
    tui_note "警告：$*"
  fi
  WARNINGS=$((WARNINGS + 1))
}

pass() {
  if [ "$RPT_MODE" -eq 1 ]; then
    log_raw "OK：$*"
    rpt_add pass "$*"
  else
    say "  OK      $*"
  fi
}

# 参考の情報。$1=本文 $2=補足（任意）
info() {
  if [ "$RPT_MODE" -eq 1 ]; then
    log_raw "情報：$*"
    rpt_add info "$1" "${2-}"
  else
    info "$1"
    [ -z "${2-}" ] || say "          $2"
  fi
}

# 止まる理由。$1=何が不足しているか $2=どうすればよいか（任意）
fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  if [ "$RPT_MODE" -eq 1 ]; then
    log_raw "要対応：$1 ${2-}"
    rpt_add fail "$1" "${2-}"
  else
    say "  要対応  $1"
    [ -z "${2-}" ] || say "          $2"
  fi
}

die() {
  printf 'エラー：%s\n' "$*" >&2
  log_raw "エラー：$*"
  exit 1
}

# 表示の幅（桁）。画面（whiptail）では枠と余白を除いた幅、文字のみのときは端末の幅（既定80、最大100）
rpt_width() {
  if [ "$TUI" -eq 1 ]; then
    _w=$(tui_size)
    printf '%s' "$((${_w#* } - 6))"
    return 0
  fi
  _w=${INSTALL_WIDTH-}
  if [ -z "$_w" ]; then
    _w=${COLUMNS:-80}
    case "$_w" in '' | *[!0-9]*) _w=80 ;; esac
    [ "$_w" -le 100 ] || _w=100
  fi
  case "$_w" in '' | *[!0-9]*) _w=80 ;; esac
  printf '%s' "$((_w - 2))"
}

# 標準入力の本文（1行目）と補足（2行目）を、幅$1で折り返す。日本語は全角2桁で数え、日本語は文字の間で、
# 英数字は空白で折り返す。1行目の先頭に$2、折り返した続きに$3を付ける（本文の位置にそろえる）。
# 本文は、かっこの外の最初の「。」で、本文と補足に分ける（補足は2行目以降）
rpt_fold() {
  LC_ALL=C awk -v w="$1" -v first="$2" -v rest="$3" -v dosplit="${4:-1}" '
function isclose(u) { return u == "、" || u == "。" || u == "）" || u == "」" || u == "，" || u == "：" || u == "！" || u == "？" || u == ")" || u == "," || u == "." }
function emit(prefix, text,    len, i, c, u, uw, j, d, cur, cw, started) {
  len = length(text); i = 1; cur = ""; cw = 0; started = 0
  while (i <= len) {
    c = substr(text, i, 1)
    if (c >= "\360") { u = substr(text, i, 4); uw = 2; i += 4 }
    else if (c >= "\340") { u = substr(text, i, 3); uw = 2; i += 3 }
    else if (c >= "\300") { u = substr(text, i, 2); uw = 1; i += 2 }
    else if (c == " ") { u = " "; uw = 1; i++ }
    else {
      j = i
      while (j <= len) { d = substr(text, j, 1); if (d == " " || d >= "\200") break; j++ }
      u = substr(text, i, j - i); uw = j - i; i = j
    }
    if (cw + uw > w && cur != "" && !isclose(u)) {
      sub(/ +$/, "", cur)
      print (started ? rest : prefix) cur
      started = 1; cur = ""; cw = 0
    }
    if (cur == "" && u == " ") continue
    cur = cur u; cw += uw
  }
  sub(/ +$/, "", cur)
  if (cur != "") print (started ? rest : prefix) cur
}
NR == 1 {
  main = $0; extra = ""
  if (dosplit) {
    depth = 0; n = length(main)
    for (i = 1; i <= n; i++) {
      t = substr(main, i, 3)
      if (t == "（" || t == "「") depth++
      else if (t == "）" || t == "」") depth--
      else if (substr(main, i, 1) == "(") depth++
      else if (substr(main, i, 1) == ")") depth--
      else if (t == "。" && depth <= 0 && i + 2 < n) { extra = substr(main, i + 3); main = substr(main, 1, i + 2); break }
    }
  }
  emit(first, main)
  if (extra != "") emit(rest, extra)
  next
}
NR == 2 && $0 != "" { emit(rest, $0) }
'
}

# 控えた1種類の結果を、見出しと件数、項目の順に表示する。$1=見出し $2=件数 $3=控え $4=注記（任意） $5=本文を分けるか
rpt_section() {
  [ "$2" -gt 0 ] || return 0
  _rw=$(rpt_width)
  say ''
  say "■ $1（$2件）"
  if [ -n "${4-}" ]; then
    _o=$(printf '%s\n' "$4" | rpt_fold "$((_rw - 2))" '  ' '  ' 0)
    while IFS= read -r _l; do say "$_l"; done <<EOF
$_o
EOF
  fi
  while IFS= read -r _e; do
    [ -n "$_e" ] || continue
    _m=${_e%%"$RPT_US"*}
    _d=${_e#*"$RPT_US"}
    _o=$(printf '%s\n%s\n' "$_m" "$_d" | rpt_fold "$((_rw - 4))" '  ・' '    ' "${5-1}")
    while IFS= read -r _l; do say "$_l"; done <<EOF
$_o
EOF
  done <<EOF
$3
EOF
}

# 前提の確認の結果を、結論、対応が必要なもの、警告、導入するもの、参考、問題なしの順に表示する。$1=1なら「確認のみ」
rpt_print() {
  _rw=$(rpt_width)
  say ''
  if [ "$RPT_N_FAIL" -gt 0 ]; then
    _c="対応が必要な点が${RPT_N_FAIL}件あります。修正してから、もう一度実行してください。"
  elif [ "$RPT_N_PLAN" -gt 0 ] && [ "${1-0}" -eq 1 ]; then
    _c="対応が必要な点はありません。インストールを開始すると、次の${RPT_N_PLAN}件を導入します。"
  elif [ "$RPT_N_PLAN" -gt 0 ]; then
    _c="このまま進めます。次の${RPT_N_PLAN}件を導入します。"
  else
    _c='このまま進めます。不足しているものはありません。'
  fi
  if [ "$RPT_N_WARN" -gt 0 ]; then _c="${_c}警告が${RPT_N_WARN}件あります。"; fi
  _o=$(printf '%s\n' "$_c" | rpt_fold "$_rw" '' '' 0)
  while IFS= read -r _l; do say "$_l"; done <<EOF
$_o
EOF
  rpt_section '対応が必要' "$RPT_N_FAIL" "$RPT_FAIL"
  rpt_section '警告' "$RPT_N_WARN" "$RPT_WARN"
  rpt_section 'このあと導入するもの' "$RPT_N_PLAN" "$RPT_PLAN" '導入には、管理者の権限（sudo）が必要です。' 1
  rpt_section '参考' "$RPT_N_INFO" "$RPT_INFO"
  rpt_section '問題なし' "$RPT_N_PASS" "$RPT_PASS" '' 0
}

# 実行の記録を、状態ディレクトリのinstall.logに書き出す（書く手順に入ったときだけ残す）
flush_log() {
  [ "$LOG_KEEP" -eq 1 ] && [ -n "$LOG_TMP" ] && [ -f "$LOG_TMP" ] && [ -d "$STATE_DIR" ] || return 0
  cat "$LOG_TMP" >>"$STATE_DIR/install.log" 2>/dev/null || true
  : >"$LOG_TMP"
}

# --- 小さな道具 --------------------------------------------------------------

# $1=KEY=VALUEの行の並び $2=KEY。最後に出てくる値（なければ空）
kv_get() {
  printf '%s\n' "$1" | sed -n "s/^$2=//p" | tail -n 1
}

# 'y' 'Yes' '1' などをyes/noにそろえる。分からなければ失敗
norm_yesno() {
  case "$1" in
    y | Y | yes | Yes | YES | true | 1) printf 'yes' ;;
    n | N | no | No | NO | false | 0) printf 'no' ;;
    *) return 1 ;;
  esac
}

# $1 >= $2（数字をドットで区切ったバージョン。先頭のvは無視する）
version_ge() {
  awk -v a="${1#v}" -v b="${2#v}" 'BEGIN {
    na = split(a, x, "."); nb = split(b, y, "."); n = (na > nb ? na : nb)
    for (i = 1; i <= n; i++) { xi = x[i] + 0; yi = y[i] + 0; if (xi > yi) exit 0; if (xi < yi) exit 1 }
    exit 0
  }'
}

# バイト数を「64 GB」の形にする
human_bytes() {
  awk -v b="$1" 'BEGIN {
    split("B KB MB GB TB", u, " "); i = 1
    while (b >= 1024 && i < 5) { b /= 1024; i++ }
    if (i <= 2 || b >= 100) printf "%d %s", b, u[i]; else printf "%.1f %s", b, u[i]
  }'
}

# 置き場のパスとして使える形か。絶対パスで、英数字と / . _ - @ + のみ
valid_path() {
  case "$1" in
    /*) ;;
    *) return 1 ;;
  esac
  case "$1" in
    *[!A-Za-z0-9/._@+-]*) return 1 ;;
  esac
  return 0
}

# 待ち受けのポートとして使える形か（1024〜65535の数字）
valid_port() {
  case "$1" in
    '' | *[!0-9]*) return 1 ;;
  esac
  [ "$1" -ge 1024 ] && [ "$1" -le 65535 ]
}

dev_path() {
  printf '%s%s' "${INSTALL_DEV_ROOT-}" "$1"
}

# 英数字32文字の秘密の値（データベースのパスワード）
random_secret() {
  LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 32
}

# $1=パス。存在する一番近い親（自分を含む）
nearest_existing() {
  p=$1
  while [ ! -e "$p" ] && [ "$p" != '/' ] && [ -n "$p" ]; do
    p=$(dirname "$p")
  done
  printf '%s' "$p"
}

# $1=パス。置き場のファイルシステムの識別（statの %d）。パスがまだなければ一番近い親で調べる
fs_id_of() {
  stat -c %d "$(nearest_existing "$1")" 2>/dev/null </dev/null || true
}

# --- ディスク ---------------------------------------------------------------

# 1行1マウント：マウント先|種類(ssd/hdd/unknown)|容量(バイト)|名前
# 仮想ディスクは、回転ディスクの印（ROTA=1）が実体と合わないことがあるのでunknownにする。
# ROTA=0は仮想側の設定で明示されたSSDの印なので、そのままssdとみなす。
# Windows（WSL2、IS_WSL=1）では、ルート（ext4.vhdx）が /mnt/wslg/distro と出るので / に読み替え、
# WSLgとドライブ（/mnt/c など）の置き場は候補から外す。ルート以外のマウント（Windows側から渡したディスクを
# distroの /etc/fstab でマウントしたもの）は、録画に使うために渡したものなので、SSDの印がなければHDDとみなす。
# 読み取り専用のディスク（RO=1）は書き込めないので候補から外す（WSL 3.0では、カーネルのヘッダーの読み取り専用の
# 仮想ディスクが /usr/src/linux-headers-*-WSL2 にマウントされ、ルート以外のマウントとしてHDDと判定されるため）
disk_table() {
  lsblk -b -P -o NAME,PKNAME,TYPE,ROTA,RO,SIZE,MOUNTPOINT,MODEL 2>/dev/null </dev/null | awk -v wsl="${IS_WSL:-0}" '
    {
      delete f
      rest = $0
      while (match(rest, /[A-Z]+="[^"]*"/)) {
        pair = substr(rest, RSTART, RLENGTH)
        eq = index(pair, "=")
        f[substr(pair, 1, eq - 1)] = substr(pair, eq + 2, length(pair) - eq - 2)
        rest = substr(rest, RSTART + RLENGTH)
      }
      n++
      name[n] = f["NAME"]; pk[n] = f["PKNAME"]; type[n] = f["TYPE"]; rota[n] = f["ROTA"]; ro[n] = f["RO"]
      size[n] = f["SIZE"]; mp[n] = f["MOUNTPOINT"]; model[n] = f["MODEL"]
      idx[f["NAME"]] = n
    }
    END {
      for (i = 1; i <= n; i++) {
        if (mp[i] == "" || mp[i] == "[SWAP]") continue
        if (type[i] == "loop" || type[i] == "rom") continue
        if (ro[i] == "1") continue
        if (mp[i] ~ /^\/boot/ || mp[i] ~ /^\/snap\//) continue
        if (wsl == 1) {
          if (mp[i] == "/mnt/wslg/distro") mp[i] = "/"
          else if (mp[i] ~ /^\/mnt\/wslg(\/|$)/ || mp[i] ~ /^\/usr\/lib\/wsl(\/|$)/ || mp[i] ~ /^\/mnt\/[a-z](\/|$)/) continue
        }
        if (mp[i] in seen) continue
        seen[mp[i]] = 1
        r = i; guard = 0
        while (pk[r] != "" && (pk[r] in idx) && guard < 5) { r = idx[pk[r]]; guard++ }
        virt = (name[r] ~ /^(vd|xvd)/ || model[r] ~ /(QEMU|VMware|VIRTUAL|Virtual|Msft)/)
        if (rota[i] == "0") kind = "ssd"
        else if (wsl == 1 && mp[i] == "/") kind = "unknown"
        else if (wsl == 1) kind = "hdd"
        else if (rota[i] == "1" && !virt) kind = "hdd"
        else kind = "unknown"
        printf "%s|%s|%s|%s\n", mp[i], kind, size[i], name[i]
      }
    }'
}

# $1=パス。そのパスが載っているファイルシステムの空き（KB）とマウント先を「空き マウント先」で出す
df_info() {
  df -Pk "$(nearest_existing "$1")" 2>/dev/null </dev/null | awk 'NR == 2 { print $4, $6 }'
}

disk_avail_kb() {
  df_info "$1" | awk '{ print $1 }'
}

DISKS=''
# DISKSに「マウント先|種類|容量|名前|空き(KB)」を読み込む
load_disks() {
  DISKS=$(disk_table | while IFS='|' read -r mp kind size name; do
    printf '%s|%s|%s|%s|%s\n' "$mp" "$kind" "$size" "$name" "$(disk_avail_kb "$mp")"
  done)
}

# kind_label は deploy/lib/disks.sh

# $1=パス。載っているディスクの種類（ssd/hdd/unknown）
kind_of_path() {
  mp=$(df_info "$1" | awk '{ print $2 }')
  [ -n "$mp" ] || { printf 'unknown'; return 0; }
  k=$(printf '%s' "$DISKS" | awk -F'|' -v m="$mp" '$1 == m { print $2; exit }')
  printf '%s' "${k:-unknown}"
}

# $1=種類。ルート以外で最も大きいマウント先（なければ空）
largest_disk() {
  printf '%s' "$DISKS" | awk -F'|' -v k="$1" '$2 == k && $1 != "/" { print $3, $1 }' | sort -n -r | head -n 1 | cut -d' ' -f2-
}

# --- 録画用のディスクの用意（docs/design/installer.md §16）は deploy/lib/disks.sh（install.sh・uninstall.shが読み込む） ---

# --- 置き場所の目印と、Miruneの外の見張り（docs/design/installer.md §17） ---------------------------------

STORAGE_MARKER=.mirune-storage

# $1=種類（ring / archive / backup）。利用者に見せる呼び名
storage_label() {
  case "$1" in
    ring) printf '全録の録画先' ;;
    archive) printf '変換済みの番組の保存先' ;;
    backup) printf 'バックアップの保存先' ;;
  esac
}

# $1=パス。ルートのディスク（/）と同じファイルシステムなら成功（パスがまだなければ一番近い親で見る）
on_root_fs() {
  [ "$(fs_id_of "$1")" = "$(stat -c %d / 2>/dev/null </dev/null || true)" ]
}

# $1=パス。/etc/fstab にあるマウント先（/ とswapを除く）の下にあり、そこがいまマウントされていなければ、
# そのマウント先を出して成功（今まさに外れているかもしれない）
under_unmounted_fstab() {
  _mounts=$(proc_path /proc/self/mounts)
  # マウント先は空白を含まない（/etc/fstab の欄は空白で区切る）
  # shellcheck disable=SC2013
  for _t in $(awk '!/^[[:space:]]*#/ && NF >= 3 && $2 != "/" && $3 != "swap" && $2 ~ /^\// { print $2 }' "$(fs_path /etc/fstab)" 2>/dev/null); do
    case "$1/" in
      "$_t"/*)
        if ! awk -v t="$_t" '$2 == t { f = 1 } END { exit !f }' "$_mounts" 2>/dev/null; then
          printf '%s' "$_t"
          return 0
        fi
        ;;
    esac
  done
  return 1
}

# $1=パス $2=見るmountinfo（省略すると /proc/self/mountinfo）。載っているマウントが、サブマウントをコンテナへ伝えられる
# （shared／slave）なら成功。伝えられないホストでバインドをrslaveにすると、Dockerがコンテナを作れないので、確かめてから使う。
# mountinfo の各行で、最も長く一致するマウント先の「任意の欄」にshared:かmaster:があるか。
# Windows（WSL2）では、インストーラーのセッションとDocker（systemd、pid 1）でマウントの見え方が別なので、/proc/1/mountinfo を渡す
host_mount_propagates() {
  _mi=$(proc_path "${2:-/proc/self/mountinfo}")
  [ -r "$_mi" ] || return 1
  _p=$(nearest_existing "$1")
  awk -v p="$_p" '{
      mp = $5
      if (!(mp == "/" || p == mp || index(p, mp "/") == 1)) next
      if (length(mp) < best) next
      best = length(mp); ok = 0
      for (i = 7; i <= NF && $i != "-"; i++) if ($i ~ /^(shared|master):/) ok = 1
    }
    END { exit !ok }' "$_mi" 2>/dev/null
}

# $1=目印のファイル $2=インストールの印。有効な目印なら成功
marker_valid() {
  [ -f "$1" ] || return 1
  [ -z "$2" ] || grep -qx "install_id=$2" "$1" 2>/dev/null
}

# 置き場所に目印を置く。$1=インストールの印 $2=動作ユーザーのuid $3=gid $4=--dry-runなら1、
# 残りは「種類=ホストのパス」。置いた（置いてある）種類をカンマ区切りでSTORAGE_MARKERS_SETに入れる。
# ルートのディスクの上の置き場所には置かない（外れないので守る必要がない）。ただし、
# - 前から目印で守っていた種類（KEEP_MARKERS。置き場所が前と同じもの）は、いまルートのディスクの上に見えても、守りから外さない
#   （ディスクが外れている最中に実行しても、守りが落ちない）
# - /etc/fstab のマウント先の下で、そこがマウントされていなければ、ディスクが外れているので、止める
place_storage_markers() {
  _id=$1 _uid=$2 _gid=$3 _dry=$4
  shift 4
  STORAGE_MARKERS_SET=''
  for _kv in "$@"; do
    _k=${_kv%%=*}
    _p=${_kv#*=}
    _label=$(storage_label "$_k")
    if on_root_fs "$_p"; then
      case " ${KEEP_MARKERS-} " in
        *" $_k "*)
          warn "${_label}（$_p）は目印で保護していますが、現在はシステムのディスクの上にあると判定されました。ディスクが外れている可能性があります。保護は解除せず、目印は再配置しません。ディスクをマウントしてから、./install/install.sh --regenerate-compose を実行してください。"
          STORAGE_MARKERS_SET="${STORAGE_MARKERS_SET:+$STORAGE_MARKERS_SET,}$_k"
          continue
          ;;
      esac
      if _t=$(under_unmounted_fstab "$_p"); then
        die "${_label}（$_p）はシステムのディスクの上にあり、/etc/fstab の $_t がマウントされていません。ディスクが外れているため、ルートのディスクに録画を開始しないよう停止します。ディスクを接続して sudo mount $_t を実行してから、もう一度実行してください。"
      fi
      say "  ${_label}（$_p）はシステムのディスクの上にあるため、目印は配置しません（外れることがないため）。"
      continue
    fi
    STORAGE_MARKERS_SET="${STORAGE_MARKERS_SET:+$STORAGE_MARKERS_SET,}$_k"
    # 置き場所を変えた（--reconfigure）あとの新しい置き場所は、まだないことがある。別のディスクの上なので、作ってから目印を置く
    if [ ! -d "$_p" ] && [ "$_dry" != 1 ]; then
      run_priv install -d -o "$_uid" -g "$_gid" -m 0755 "$_p" || die "${_label}（$_p）を作成できませんでした。"
    fi
    if marker_valid "$_p/$STORAGE_MARKER" "$_id"; then
      say "  ${_label}（$_p）の目印は、配置済みです。"
      continue
    fi
    if [ "$_dry" = 1 ]; then
      say "  ${_label}（$_p）に目印（$STORAGE_MARKER）を配置します（--dry-runのため、配置していません）。"
      continue
    fi
    _m=$(mktemp)
    printf 'mirune_storage=1\nkind=%s\ninstall_id=%s\ncreated=%s\nhost_path=%s\n' \
      "$_k" "$_id" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$_p" >"$_m"
    if run_priv install -m 0644 -o "$_uid" -g "$_gid" "$_m" "$_p/$STORAGE_MARKER"; then
      say "  ${_label}（$_p）に目印（$STORAGE_MARKER）を配置しました。"
    else
      rm -f "$_m"
      die "${_label}（$_p）に目印を配置できませんでした。"
    fi
    rm -f "$_m"
  done
}

# 「種類=ホストのパス」を受けて、ディスクが外れているおそれのある置き場所を調べる。前から守っていた種類（KEEP_MARKERS）
# 以外で、システムのディスクの上にあり、/etc/fstab のマウント先がマウントされていなければ、「種類 パス マウント先」を出して成功。
# ディレクトリを作る前に止めるのに使う（外れたディスクのマウント先の下に、ルートのディスクのディレクトリを作らない）
unattached_storage() {
  for _kv in "$@"; do
    _k=${_kv%%=*}
    _p=${_kv#*=}
    case " ${KEEP_MARKERS-} " in *" $_k "*) continue ;; esac
    on_root_fs "$_p" || continue
    if _t=$(under_unmounted_fstab "$_p"); then
      printf '%s %s %s' "$_k" "$_p" "$_t"
      return 0
    fi
  done
  return 1
}

# $1=パス。載っているマウントのsystemdの単位の名前（srv-mirune-disk1.mount）。ルートのディスクの上なら失敗
storage_mount_unit() {
  on_root_fs "$1" && return 1
  _mp=$(df_info "$1" | awk '{ print $2 }')
  [ -n "$_mp" ] && [ "$_mp" != / ] || return 1
  systemd-escape --path --suffix=mount "$_mp" 2>/dev/null </dev/null
}

WATCH_MARK='# Miruneのインストーラーが置きました（docs/design/installer.md §17.4）'

# Miruneの外の見張りのsystemdの部品を置く。$1=動作ユーザー $2=deployのディレクトリ $3=--dry-runなら1、残りは置き場所のパス。
# 中身が変わったときだけ書き、書いたらdaemon-reloadしてタイマーを有効にする
install_storage_watch() {
  _user=$1 _deploy=$2 _dry=$3
  shift 3
  _units=''
  for _p in "$@"; do
    _u=$(storage_mount_unit "$_p") || continue
    case " $_units " in *" $_u "*) ;; *) _units="$_units $_u" ;; esac
  done
  _units=${_units# }
  _svc=$(mktemp)
  _tmr=$(mktemp)
  _dropin=$(mktemp)
  # 動作ユーザーがdockerグループにいなくても（Dockerが入っていたマシンで、別のユーザーを動作ユーザーにした場合など）、
  # 見張りがdockerを利用できるように、サービスにdockerグループを足す。dockerを使えないと、workerの有無も読めない
  _grp=''
  if grep -qs '^docker:' "$(fs_path /etc/group)"; then
    _grp='SupplementaryGroups=docker\n'
  else
    warn 'dockerグループが見つかりません。録画用のディスクの監視は、dockerを使用できないと、workerが動作しているかを確認できません（dockerグループを作成してから、./install/install.sh --regenerate-compose を実行してください）。'
  fi
  printf '%s\n[Unit]\nDescription=Mirune: check the recording storage\nAfter=docker.service\n\n[Service]\nType=oneshot\nUser=%s\n%bEnvironment=MIRUNE_DEPLOY_DIR=%s\nExecStart=/bin/sh %s/storage/watch.sh\n' \
    "$WATCH_MARK" "$_user" "$_grp" "$_deploy" "$_deploy" >"$_svc"
  printf '%s\n[Unit]\nDescription=Mirune: check the recording storage every minute\n\n[Timer]\nOnBootSec=30s\nOnUnitActiveSec=60s\nAccuracySec=5s\n\n[Install]\nWantedBy=timers.target\n' \
    "$WATCH_MARK" >"$_tmr"
  if [ -n "$_units" ]; then
    # Requires（RequiresMountsFor）にしない：ディスクがないとDockerそのものが起動せず、ほかのコンテナまで止まる
    printf '%s\n# 録画用のディスクのマウントを待ってから、Dockerを起動する（見つからなければ、マウントが諦めたあとに起動する）\n[Unit]\nWants=%s\nAfter=%s\n' \
      "$WATCH_MARK" "$_units" "$_units" >"$_dropin"
  fi
  _changed=0
  for _pair in "$_svc:/etc/systemd/system/mirune-storage-watch.service" "$_tmr:/etc/systemd/system/mirune-storage-watch.timer" \
    "$_dropin:/etc/systemd/system/docker.service.d/mirune-storage.conf"; do
    _src=${_pair%%:*}
    _dst=${_pair#*:}
    if [ ! -s "$_src" ]; then
      # 待つマウントがない：前に置いたdocker.serviceの追加の設定があれば外す
      if [ -f "$(fs_path "$_dst")" ]; then
        if [ "$_dry" = 1 ]; then say "  $_dst を削除します（--dry-runのため、削除していません）。"; else run_priv rm -f "$(fs_path "$_dst")"; _changed=1; fi
      fi
      continue
    fi
    if [ -f "$(fs_path "$_dst")" ] && cmp -s "$_src" "$(fs_path "$_dst")"; then continue; fi
    if [ "$_dry" = 1 ]; then
      say "  $_dst を配置します（--dry-runのため、配置していません）。"
    else
      put_system_file "$_src" "$_dst" 0644 || { rm -f "$_svc" "$_tmr" "$_dropin"; die "$_dst を配置できませんでした。"; }
      _changed=1
    fi
  done
  rm -f "$_svc" "$_tmr" "$_dropin"
  [ "$_dry" = 0 ] || return 0
  if [ "$_changed" = 1 ]; then
    run_priv systemctl daemon-reload </dev/null || warn 'systemctl daemon-reloadに失敗しました。'
  fi
  if run_priv systemctl enable --now mirune-storage-watch.timer </dev/null >/dev/null 2>&1; then
    say '  録画用のディスクの監視（mirune-storage-watch.timer）を有効にしました。'
  else
    warn '録画用のディスクの監視（mirune-storage-watch.timer）を有効にできませんでした。sudo systemctl enable --now mirune-storage-watch.timer を実行してください。'
  fi
}

# 廃止したLAN越しのカードリーダー（usbip）の部品（docs/design/tuner-pc-decode.md §5.3）。導入済みの環境から削除する
CARD_USBIP_UNIT=/etc/systemd/system/mirune-card-usbip.service
CARD_USBIP_MODULES=/etc/modules-load.d/mirune-usbip.conf
# 全録の状態ディレクトリ（<データ>/mirakc-a）にあった、接続の設定と記録
CARD_REMOTE_STATE_FILES='card-remote.conf card-remote.last card-remote.status card-remote.reader card-usbip.ready .card-usbip.pending'

# 廃止したLAN越しのカードリーダーの部品が残っているか。$1=データのディレクトリ
card_usbip_leftover() {
  [ -f "$(fs_path "$CARD_USBIP_UNIT")" ] || [ -f "$(fs_path "$CARD_USBIP_MODULES")" ] && return 0
  for _f in $CARD_REMOTE_STATE_FILES; do
    [ ! -f "$1/mirakc-a/$_f" ] || return 0
  done
  return 1
}

# 廃止したLAN越しのカードリーダーの部品を削除する（docs/design/tuner-pc-decode.md §5.3）。
# 待機のサービスを止めて削除し、vhci-hcdの読み込みの設定と、全録の状態ディレクトリの接続の設定・記録を削除する。
# 接続中のリーダーは、先に usbip detach で切断する（切断しないと、相手のマシンでは再起動まで使用できない）。
# 導入したusbipのパッケージは削除しない（ほかの用途で使用しているかもしれないため）。残っていなければ何もしない。
# $1=データのディレクトリ $2=--dry-runなら1
remove_card_usbip() {
  _data=$1 _dry=$2
  card_usbip_leftover "$_data" || return 0
  if [ "$_dry" = 1 ]; then
    say '  LAN越しのカードリーダーは廃止しました。待機のサービス（mirune-card-usbip.service）と接続の設定を削除します（--dry-runのため、削除していません）。'
    return 0
  fi
  say '  LAN越しのカードリーダーは廃止しました。待機のサービス（mirune-card-usbip.service）と接続の設定を削除します。'
  _unit=0
  if [ -f "$(fs_path "$CARD_USBIP_UNIT")" ]; then
    _unit=1
    run_priv systemctl disable --now mirune-card-usbip.service </dev/null >/dev/null 2>&1 || true
  fi
  # 接続していた相手（前に接続した相手、なければ設定の相手）からの接続を切断する
  _st=$_data/mirakc-a
  _prev=$(head -n 1 "$_st/card-remote.last" 2>/dev/null | tr -cd 'A-Za-z0-9.-' || true)
  [ -n "$_prev" ] || _prev=$(sed -n 's/^address=//p' "$_st/card-remote.conf" 2>/dev/null | head -n 1 | tr -cd 'A-Za-z0-9.-' || true)
  _detached=0
  if [ -n "$_prev" ] && command -v usbip >/dev/null 2>&1; then
    # usbip port の相手は、管理者でないと読み取れない
    _ports=$(run_priv usbip port 2>/dev/null </dev/null | awk -v h="$_prev" '
      /^Port [0-9]+:/ { p = $2; sub(/:$/, "", p) }
      /usbip:\/\// { a = $0; sub(/.*usbip:\/\//, "", a); sub(/[:\/].*/, "", a); if (p != "" && a == h) print p }' || true)
    for _p in $_ports; do
      if run_priv usbip detach -p "$_p" </dev/null >/dev/null 2>&1; then
        _detached=1
      else
        warn "LAN越しのカードリーダー（ポート$_p）を切断できませんでした。録画サーバーを再起動すると切断されます。"
      fi
    done
  fi
  for _f in "$CARD_USBIP_UNIT" "$CARD_USBIP_MODULES"; do
    if [ -f "$(fs_path "$_f")" ]; then
      if run_priv rm -f "$(fs_path "$_f")"; then say "  $_f を削除しました。"; else warn "$_f を削除できませんでした。手動で削除してください。"; fi
    fi
  done
  if [ "$_unit" = 1 ]; then
    run_priv systemctl daemon-reload </dev/null || warn 'systemctl daemon-reloadに失敗しました。'
  fi
  for _f in $CARD_REMOTE_STATE_FILES; do
    [ ! -f "$_st/$_f" ] || run_priv rm -f "$_st/$_f" || warn "$_st/$_f を削除できませんでした。"
  done
  # 切断したら、全録のコンテナのpcscdにリーダーを読み直させる
  if [ "$_detached" = 1 ] && [ -d "$_st" ]; then
    run_priv touch "$_st/restart-pcscd" 2>/dev/null || true
  fi
  say '  導入したusbipのツール（パッケージ）は削除していません。'
}

# --- デバイス ---------------------------------------------------------------

# DVB（PT3など）のデバイスがあるか
detect_dvb() {
  d=$(dev_path /dev/dvb)
  [ -d "$d" ] || return 1
  for a in "$d"/adapter*; do
    [ -e "$a" ] && return 0
  done
  return 1
}

# $1=/dev/dri のディレクトリ。レンダーノード（renderD*）があるか
has_render_node() {
  for n in "$1"/renderD*; do
    [ -e "$n" ] && return 0
  done
  return 1
}

# 動的な番号のチューナーのノードを「パス メジャー番号」で出す（ホストの /dev のパス）
detect_tuner_nodes() {
  root=${INSTALL_DEV_ROOT-}
  for node in "$root"/dev/px4video* "$root"/dev/pxmlt8video* "$root"/dev/pxmlt5video* \
    "$root"/dev/isdb*video* "$root"/dev/pxm1urvideo* "$root"/dev/pxs1urvideo* "$root"/dev/pt3video* "$root"/dev/pt1video*; do
    [ -e "$node" ] || continue
    hex=$(stat -c %t "$node" 2>/dev/null </dev/null || true)
    [ -n "$hex" ] || continue
    printf '%s %s\n' "${node#"$root"}" "$(printf '%d' "0x$hex")"
  done | sort
}

# NVIDIAのGPUのデバイスのノードを、ホストの /dev のパスで1行に1つ出す（いま存在するものだけ）。
# workerのcomposeに devices: で明記して、Docker自身に許したデバイスとして覚えさせるのに使う。明記しないと、
# NVIDIA Container Toolkitが起動時に横から足した許可が、systemctl daemon-reload（OSの自動更新、パッケージの導入でも
# 起きる）でsystemd側の管理に書き直されて消え、動作中のworkerだけがGPUを見失う（docs/design/skeleton.md §2.2.1）。
# 存在しないデバイスを devices: に書くとコンテナが起動できないので、いま在るものだけを書く。
# Windows（WSL2）のGPUは /dev/dxg で、/dev/nvidia* はないので、何も出さない。MIGの /dev/nvidia-caps は使わない
detect_nvidia_nodes() {
  [ "${IS_WSL:-0}" -eq 0 ] || return 0
  root=${INSTALL_DEV_ROOT-}
  for node in "$root"/dev/nvidia[0-9]* "$root"/dev/nvidiactl "$root"/dev/nvidia-uvm \
    "$root"/dev/nvidia-uvm-tools "$root"/dev/nvidia-modeset; do
    [ -e "$node" ] || continue
    printf '%s\n' "${node#"$root"}"
  done
}

# /sys の前置き（試験で差し替える）
sys_path() {
  printf '%s%s' "${INSTALL_SYS_ROOT-}" "$1"
}

# USBのカードリーダー（CCID）があるか。
# 機種のIDやlsusbの説明の言葉では見分けられないものがある（Realtekの複合デバイス0bda:0169は、説明が
# 「Mass Storage Device」で、SDカードのリーダーとICカードのリーダーが1つのデバイスに同居する）。
# そこで、USBのインターフェースのクラスが0x0b（Chip/SmartCard）のものがあるかを第一の根拠にする：
#   1. /sys/bus/usb/devices/*/bInterfaceClassが0b（lsusbがなくても読める。権限もいらない）
#   2. sysfsが読めないときはlsusb -vの「bInterfaceClass 11 Chip/SmartCard」
#   3. それでも見つからないとき、lsusbの説明か、よく使われる機種のIDで見分ける
detect_card_reader() {
  [ -d "$(dev_path /dev/bus/usb)" ] || return 1
  usbdir=$(sys_path /sys/bus/usb/devices)
  if [ -d "$usbdir" ]; then
    for f in "$usbdir"/*/bInterfaceClass; do
      [ -f "$f" ] || continue
      class=$(cat "$f" 2>/dev/null </dev/null || true)
      case "$class" in 0b | 0B) return 0 ;; esac
    done
  elif command -v lsusb >/dev/null 2>&1; then
    if lsusb -v 2>/dev/null </dev/null | grep -qE 'bInterfaceClass[[:space:]]+(11|0x0b)([[:space:]]|$)'; then
      return 0
    fi
  fi
  command -v lsusb >/dev/null 2>&1 || return 1
  lsusb 2>/dev/null </dev/null | grep -qiE 'ID (04e6:(5810|511a|5116)|072f:(90cc|b100|2200))|smart ?card|CCID|card reader|SCR[0-9]{3,}|ACR[0-9]{2,}'
}

# ホストのpcscdが動いているか（コンテナの中のpcscdとUSBの取り合いになる）
host_pcscd_active() {
  command -v systemctl >/dev/null 2>&1 || return 1
  for unit in pcscd.socket pcscd.service; do
    if systemctl is-active "$unit" >/dev/null 2>&1 </dev/null; then return 0; fi
  done
  return 1
}

# --- チューナーの機器とドライバー（docs/design/installer.md §20） ------------------------------------
# ドライバーが入っていなくても見つけられるよう、/sys のPCIとUSBのIDで見分ける。対象は、このマシンにつないだものだけ。
# IDの出どころ：PT1・PT2・PT3はLinuxのdrivers/media/pci/pt1/pt1.c・pt3/pt3.cのpci_device_id、
# PX系とe-Betterはpx4_drv（tsukumijima版）のdriver/px4_usb.hのusb_device_id

# px4_drv（DKMSのdeb）の固定。SHA-256はGitHubがリリースの配布物に付けた値
PX4_DRV_VERSION=0.7.1
PX4_DRV_SHA256=91ae2a4fd6c22182fb98286644caf3b63f1ff0a0210e54c33107d6f061b92ca1

# このマシンのチューナーの機器を「機種|ドライバー」で1行に1つ出す（同じ機種が複数あれば複数行）。
# ドライバーはearth_pt3（PT3）、earth_pt1（PT1・PT2）、px4_drv（PX系とe-Better）。
# $1=virtualなら、仮想のUSBのコントローラーに接続した機器（px4_drv）のみ
detect_tuner_hw() {
  for _d in "$(sys_path /sys/bus/pci/devices)"/*; do
    [ "${1-}" != virtual ] || break
    [ -f "$_d/vendor" ] && [ -f "$_d/device" ] || continue
    _id="$(cat "$_d/vendor" 2>/dev/null):$(cat "$_d/device" 2>/dev/null)"
    case "$_id" in
      0x1172:0x4c15)
        # Alteraの汎用のIDなので、サブシステム（ee8d:0368）までそろったものだけをPT3とみなす（pt3.cの表と同じ）
        [ "$(cat "$_d/subsystem_vendor" 2>/dev/null):$(cat "$_d/subsystem_device" 2>/dev/null)" = 0xee8d:0x0368 ] &&
          echo 'PT3|earth_pt3'
        ;;
      0x10ee:0x211a) echo 'PT1|earth_pt1' ;;
      0x10ee:0x222a) echo 'PT2|earth_pt1' ;;
    esac
  done
  for _d in "$(sys_path /sys/bus/usb/devices)"/*; do
    [ -f "$_d/idVendor" ] && [ -f "$_d/idProduct" ] || continue
    [ "$(cat "$_d/idVendor" 2>/dev/null)" = 0511 ] || continue
    case "$(cat "$_d/idProduct" 2>/dev/null)" in
      083f) _m=PX-W3U4 ;;
      084a) _m=PX-Q3U4 ;;
      023f) _m=PX-W3PE4 ;;
      024a) _m=PX-Q3PE4 ;;
      073f) _m=PX-W3PE5 ;;
      074a) _m=PX-Q3PE5 ;;
      084e) _m=PX-MLT5U ;;
      024e) _m=PX-MLT5PE ;;
      924e) _m=DTV02A-5TS-P ;;
      0252) _m=PX-MLT8PE3 ;;
      0253) _m=PX-MLT8PE ;;
      004b | 084b) _m=DTV02A-1T1S-U ;;
      0254) _m=DTV02A-4TS-P ;;
      0854) _m=PX-M1UR ;;
      0855) _m=PX-S1UR ;;
      0052) _m=DTV03A-1TU ;;
      *) continue ;;
    esac
    [ "${1-}" != virtual ] || usb_on_virtual_controller "${_d##*/}" || continue
    echo "$_m|px4_drv"
  done
} 2>/dev/null

# 仮想マシンなら成功。systemd-detect-virtがなければ、DMIのメーカーがQEMUかを見る
is_vm() {
  if command -v systemd-detect-virt >/dev/null 2>&1; then
    systemd-detect-virt --vm >/dev/null 2>&1 </dev/null
  else
    [ "$(cat "$(sys_path /sys/class/dmi/id/sys_vendor)" 2>/dev/null)" = QEMU ]
  fi
}

# $1=USBの機器の名前（1-1、2-1.4など）。ルートハブ（usbN）の親のPCIの機器が、qemuの仮想のコントローラーなら成功。
# PCIでVMに渡した実機のコントローラーと、PCIの親がないもの（usbipのvhci_hcd）は対象外
usb_on_virtual_controller() {
  _pci=$(sys_path /sys/bus/usb/devices)/usb${1%%-*}/..
  [ "$(cat "$_pci/vendor" 2>/dev/null)" = 0x1b36 ] || [ "$(cat "$_pci/subsystem_vendor" 2>/dev/null)" = 0x1af4 ]
}

# コンテナ（LXCなど）の中なら成功
is_container() {
  command -v systemd-detect-virt >/dev/null 2>&1 && systemd-detect-virt --container >/dev/null 2>&1 </dev/null
}

# Proxmox VEのホストなら成功
is_proxmox_host() {
  command -v pveversion >/dev/null 2>&1 && command -v pct >/dev/null 2>&1 && [ -d "$(fs_path /etc/pve)" ]
}

# $1=usb_tuner_in_vmの出力。仮想マシンのUSBのチューナーの警告の文
usb_tuner_vm_message() {
  printf 'このマシンは仮想マシンで、USB接続のチューナー（%s）が見つかりました。仮想マシンにUSBで接続したチューナーは、受信の途中でドロップが発生し、録画の映像と音声が乱れます。チューナーは仮想化のホスト（Proxmoxなど）で受信し、ネットワーク越しのマシンとしてMiruneに登録してください。Proxmoxのホスト、またはチューナーをつないだUbuntuかDebianのマシンで ./deploy/install/install.sh --tuner-pc を実行すると、必要な設定を行います（手順書3.5）。' \
    "$(printf '%s\n' "$1" | awk -F'|' 'NF { printf "%s%s", (n++ ? "、" : ""), $1 }')"
}

# 仮想マシンで、仮想のUSBのコントローラーに接続したチューナーを「機種|ドライバー」で出す（受信の途中でドロップする構成）
usb_tuner_in_vm() {
  if is_vm; then detect_tuner_hw virtual | sort -u; fi
}

# $1=detect_tuner_hwの出力。デバイスがまだ無い（ドライバーが要る）ドライバーを空白区切りで出す。
# DVB（/dev/dvb）か、chardev版のpt3_drv・pt1_drvのノードがあればPT系は済み。px4_drvのノードがあればPX系は済み
tuner_drivers_needed() {
  _need=''
  case "$1" in
    *'|earth_pt'*)
      if [ "${DET_DVB:-no}" = no ] && ! printf '%s\n' "${DET_NODES-}" | grep -q '/dev/pt[13]video'; then
        printf '%s\n' "$1" | grep -q '|earth_pt3$' && _need="$_need earth_pt3"
        printf '%s\n' "$1" | grep -q '|earth_pt1$' && _need="$_need earth_pt1"
      fi
      ;;
  esac
  case "$1" in
    *'|px4_drv'*)
      printf '%s\n' "${DET_NODES-}" | grep -qE '/dev/(px4|pxmlt|pxm1ur|pxs1ur|isdb)' || _need="$_need px4_drv"
      ;;
  esac
  printf '%s' "${_need# }"
}

# $1=モジュールの名前。このカーネルにモジュールのファイルがあるか
kernel_module_exists() {
  command -v modinfo >/dev/null 2>&1 && modinfo -n "$1" >/dev/null 2>&1 </dev/null
}

# Secure Bootが有効か（DKMSで作ったpx4_drvは、鍵を登録するまで読み込めない）
secure_boot_enabled() {
  command -v mokutil >/dev/null 2>&1 && mokutil --sb-state 2>/dev/null </dev/null | grep -qi 'SecureBoot enabled'
}

# チューナーのドライバーを入れて読み込む。$1=要るドライバー（空白区切り） $2=OSのID（ubuntu / debian）
install_tuner_drivers() {
  _kr=$(uname -r)
  for _drv in $1; do
    case "$_drv" in
      earth_pt3 | earth_pt1)
        if ! kernel_module_exists "$_drv"; then
          # Ubuntuは、PT1・PT3のドライバーが追加のモジュールのパッケージにある（クラウド向けのカーネルでは入っていない）
          [ "$2" = ubuntu ] || die "このカーネル（$_kr）に、チューナーのドライバー（$_drv）がありません。手順書3.5を参照して、ドライバーのあるカーネルを使用してください。"
          say "  導入しています：linux-modules-extra-$_kr（PT1・PT2・PT3のドライバーを含みます）"
          apt_run update -q >/dev/null || die 'パッケージの一覧を取得できませんでした。インターネットに接続されているか確認してください。'
          apt_run install -y "linux-modules-extra-$_kr" >/dev/null ||
            die "linux-modules-extra-$_kr をインストールできませんでした。このカーネルに合うパッケージがないときは、手順書3.5を確認してください。"
        fi
        run_priv modprobe "$_drv" || die "チューナーのドライバー（$_drv）を読み込めませんでした（sudo dmesgで原因を確認してください）。"
        say "  チューナーのドライバー（$_drv）を読み込みました。"
        ;;
      px4_drv)
        _deb=$(mktemp)
        _url="https://github.com/tsukumijima/px4_drv/releases/download/v$PX4_DRV_VERSION/px4-drv-dkms_${PX4_DRV_VERSION}_all.deb"
        say "  取得しています：px4_drv $PX4_DRV_VERSION（$_url）"
        if ! curl -fsSL -o "$_deb" "$_url" </dev/null || [ ! -s "$_deb" ]; then
          rm -f "$_deb"
          die 'px4_drvを取得できませんでした。インターネットに接続されているか確認してください。'
        fi
        _sum=$(sha256sum "$_deb" 2>/dev/null | cut -d' ' -f1)
        if [ "$_sum" != "${INSTALL_PX4_DRV_SHA256:-$PX4_DRV_SHA256}" ]; then
          rm -f "$_deb"
          die "取得したpx4_drvのSHA-256が、想定の値と異なります（取得：${_sum:-なし}）。配布物が差し替えられた可能性があるため、導入せずに停止します。"
        fi
        # apt-getは、ファイルの名前が.debで終わると、そのファイルを入れるものと見なす
        mv "$_deb" "$_deb.deb"
        _deb="$_deb.deb"
        TMP_FILES="$TMP_FILES $_deb"
        # ProxmoxのカーネルのヘッダーはProxmox独自の名前。総称のパッケージは、既定の系列と動作中の系列の2つ
        case "$_kr" in
          *-pve)
            _headers="proxmox-headers-$_kr"
            _metas="proxmox-default-headers proxmox-headers-$(printf '%s' "$_kr" | cut -d. -f1,2)"
            ;;
          *)
            _headers="linux-headers-$_kr"
            case "$2" in ubuntu) _metas=linux-headers-generic ;; *) _metas=linux-headers-amd64 ;; esac
            ;;
        esac
        say "  導入しています：dkms、$_headers、px4_drv（ドライバーをこのマシンでビルドします。数分かかります）"
        if ! apt_run update -q >/dev/null; then
          # 契約のないエンタープライズのリポジトリが有効なProxmoxでは、更新が失敗しても導入できる
          case "$_kr" in
            *-pve) say '  パッケージの一覧の一部を取得できませんでした。このまま続行します。' ;;
            *) die 'パッケージの一覧を取得できませんでした。インターネットに接続されているか確認してください。' ;;
          esac
        fi
        if ! apt_run install -y dkms "$_headers" >/dev/null; then
          case "$_kr" in
            *-pve)
              apt_run install -y dkms "pve-headers-$_kr" >/dev/null ||
                die "dkmsか$_headers をインストールできませんでした。Proxmoxのパッケージのリポジトリの設定を確認して、もう一度実行してください。"
              ;;
            *) die "dkmsか$_headers をインストールできませんでした。上の表示で原因を確認してください。" ;;
          esac
        fi
        # 総称のパッケージがないと、カーネルを更新したあとにドライバーをビルドできず、デバイスが作成されない
        for _meta in $_metas; do
          apt_run install -y "$_meta" >/dev/null ||
            warn "$_meta をインストールできませんでした。カーネルを更新したあとは、もう一度このコマンドを実行してください。"
        done
        chmod 644 "$_deb"
        apt_run install -y "$_deb" >/dev/null || die 'px4_drvをインストールできませんでした（ビルドに失敗したときは、sudo dkms statusで確認してください）。'
        # px4_drvのチューナーごとのバッファの既定（2048パケット、地デジで約0.2秒）は、ホストが書き込みで忙しいとあふれて全局が欠ける。
        # 2 MiBに収まる11155パケット（約1秒）にする
        _conf=$(mktemp)
        printf '%s\noptions px4_drv tsdev_max_packets=11155\n' "$SETUP_MARK" >"$_conf"
        put_system_file "$_conf" /etc/modprobe.d/px4_drv.conf 0644 || die 'px4_drvの設定を配置できませんでした。'
        rm -f "$_conf"
        if ! run_priv modprobe px4_drv; then
          if secure_boot_enabled; then
            die 'px4_drvを読み込めませんでした。Secure Bootが有効なため、ドライバーの鍵の登録が必要です。sudo mokutil --import /var/lib/dkms/mok.pubを実行してパスワードを設定し、再起動して「Enroll MOK」を選択してから、もう一度実行してください（手順書3.5）。'
          fi
          die 'px4_drvを読み込めませんでした（sudo dmesgで原因を確認してください）。'
        fi
        say '  チューナーのドライバー（px4_drv）を導入して読み込みました。カーネルを更新したときも、自動で再ビルドします。'
        ;;
    esac
  done
  # デバイスのファイル（/dev）ができるのを待つ
  if command -v udevadm >/dev/null 2>&1; then run_priv udevadm settle >/dev/null 2>&1 || true; fi
}

# --- ポート -----------------------------------------------------------------

# $1=ほかのプログラムの待ち受けのアドレス（ssのローカルのアドレスから、ポートを除いたもの） $2=Miruneが待ち受けるアドレス
# （127.0.0.1か0.0.0.0）。同じポートで取り合うなら成功。Linuxの決まりでは、0.0.0.0はどのIPv4のアドレスとも、
# すべてのアドレスの待ち受け（0.0.0.0、*、[::]）はどれとも取り合う。127.0.0.1は、127.0.0.1とすべてのアドレスの待ち受けとだけ
# 取り合い、tailnetやLANのアドレスだけの待ち受け（tailscale serve --tcpのtailscaledなど）とは取り合わない
addr_conflicts() {
  _a=${1#\[}
  _a=${_a%\]}
  _a=${_a%%"%"*}
  case "$_a" in
    0.0.0.0 | '*' | :: | ::ffff:0.0.0.0) return 0 ;;
  esac
  case "$2" in
    127.0.0.1)
      case "$_a" in
        127.0.0.1 | ::ffff:127.0.0.1) return 0 ;;
      esac
      return 1
      ;;
  esac
  # 0.0.0.0（IPv4のみで待ち受ける）は、IPv4のアドレスとだけ取り合う
  case "$_a" in
    ::ffff:*) return 0 ;;
    *:*) return 1 ;;
  esac
  return 0
}

# $1=docker psのPortsの欄（1行に1つのコンテナ。「名前 ポートの欄」の形でもよい） $2=ポート。
# ホストの側でそのポートを公開している行があれば、その行の最初の語（名前）を出して成功。
# 範囲の公開（127.0.0.1:40780-40790->40780-40790/tcp）も見る
ports_cover() {
  printf '%s\n' "$1" | awk -v p="$2" '
    {
      n = split($0, t, /,? +/)
      for (i = 1; i <= n; i++) {
        if (!match(t[i], /:[0-9]+(-[0-9]+)?->/)) continue
        r = substr(t[i], RSTART + 1, RLENGTH - 3)
        a = r; b = r
        if (index(r, "-")) { a = substr(r, 1, index(r, "-") - 1); b = substr(r, index(r, "-") + 1) }
        if (p + 0 >= a + 0 && p + 0 <= b + 0) { print $1; found = 1; exit }
      }
    }
    END { exit !found }'
}

# $1=ポート $2=Miruneが待ち受けるアドレス（127.0.0.1か0.0.0.0。既定0.0.0.0）。そのアドレスと取り合う待ち受けがあれば、
# 使っているプロセスの名前（不明なら「別のプログラム」）を出して成功
port_listener() {
  _bind=${2:-0.0.0.0}
  line=$(ss -ltnHp 2>/dev/null </dev/null | awk -v p="$1" '$4 ~ (":" p "$") { print }' | while IFS= read -r _l; do
    _local=$(printf '%s\n' "$_l" | awk '{ print $4 }')
    if addr_conflicts "${_local%:*}" "$_bind"; then
      printf '%s\n' "$_l"
      break
    fi
  done)
  [ -n "$line" ] || return 1
  proc=$(printf '%s' "$line" | sed -n 's/.*users:(("\([^"]*\)".*/\1/p')
  printf '%s' "${proc:-別のプログラム}"
}

# --- Windows（WSL2） -----------------------------------------------------------

proc_path() {
  printf '%s%s' "${INSTALL_PROC_ROOT-}" "$1"
}

# 全録のHDDのI/Oスケジューラ（docs/design/recording-stability.md §6）。$1=ディスクの名前（sdbなど）。
# スケジューラがnoneだと、CM解析などのionice（低い優先度）が効かず、全録の書き込みが待たされることがある。
# 勧める文を出すだけで、何も変えない（udevの規則はこのマシン全体のディスクに及び、root権限の恒久の変更のため）。
# nvme・SDカード・仮想のループなどは対象外。sd*で回転ディスクでない（SSD）ものも対象外（仮想ディスクのvd*は印が当てにならないので勧める）
io_scheduler_advice() {
  _d=$1
  case "$_d" in
    '' | nvme* | mmcblk* | loop* | dm-* | md*) return 0 ;;
  esac
  _q=$(fs_path "/sys/block/$_d/queue")
  [ -r "$_q/scheduler" ] || return 0
  case "$_d" in
    sd*) [ "$(cat "$_q/rotational" 2>/dev/null || true)" = 1 ] || return 0 ;;
  esac
  _all=$(tr -d '[]' <"$_q/scheduler")
  _cur=$(sed -n 's/.*\[\([a-z0-9_-]*\)\].*/\1/p' "$_q/scheduler")
  [ "$_cur" = none ] || return 0
  case " $_all " in
    *' mq-deadline '*) _alt=mq-deadline ;;
    *' bfq '*) _alt=bfq ;;
    *) return 0 ;;
  esac
  warn "全録のディスク（$_d）のI/Oスケジューラが none です。録画の書き込みと、CM解析や変換の読み出しが競合するとき、後者の優先度を下げる設定（ionice）が有効にならず、全録の書き込みが待たされることがあります。$_alt にすることをおすすめします（このインストーラーは変更しません。手順書3.3「I/Oスケジューラ」）。SSDなら none のままで構いません。"
}

# $1=パス。そのパスのファイルシステムが載っているディスクの名前（sdbなど）。分からなければ空
disk_name_of() {
  command -v findmnt >/dev/null 2>&1 || return 0
  _src=$(findmnt -n -o SOURCE -T "$(nearest_existing "$1")" 2>/dev/null </dev/null | head -n 1 || true)
  case "$_src" in /dev/*) ;; *) return 0 ;; esac
  _pk=''
  if command -v lsblk >/dev/null 2>&1; then
    _pk=$(lsblk -dno PKNAME "$_src" 2>/dev/null </dev/null | head -n 1 || true)
  fi
  printf '%s' "${_pk:-${_src#/dev/}}"
}

# WindowsのWSL2の上で動いているか
is_wsl2() {
  [ -e "$(proc_path /proc/sys/fs/binfmt_misc/WSLInterop)" ] && return 0
  case "$(uname -r 2>/dev/null || true)" in
    *[Mm]icrosoft* | *WSL2*) return 0 ;;
  esac
  return 1
}

# $1=パス。そのパスのファイルシステムの種類（分からなければ空）
fs_type_of() {
  command -v findmnt >/dev/null 2>&1 || return 0
  findmnt -n -o FSTYPE -T "$(nearest_existing "$1")" 2>/dev/null </dev/null | head -n 1 || true
}

# $1=パス。Windowsのドライブ（/mnt/c など。9P）の上なら成功。遅くて録画やデータベースに使えない
on_windows_drive() {
  case "$1" in
    /mnt/[a-z] | /mnt/[a-z]/*) return 0 ;;
  esac
  case "$(fs_type_of "$1")" in
    9p | drvfs | v9fs | virtiofs) return 0 ;;
  esac
  return 1
}

# $1=パス。WSL2のsystemdを有効にしたdistroでは、`wsl -d`で入ったセッションと、systemd（Dockerを動かす側）の
# マウントの見え方が別になる。セッションで後からマウントした置き場は、Dockerからは見えず、コンテナは下の空の
# ディレクトリに書いてしまう。
# パスの載っているマウントが、systemdの側（pid 1）の一覧にもあれば成功。なければマウント先を出して失敗。
# ルートの上のパスと、一覧を読めないときは成功にする
mount_visible_to_system() {
  _mp=$(df_info "$1" | awk '{ print $2 }')
  [ -n "$_mp" ] && [ "$_mp" != / ] || return 0
  _mi=$(proc_path /proc/1/mountinfo)
  [ -r "$_mi" ] || return 0
  if awk -v m="$_mp" '$5 == m { found = 1 } END { exit !found }' "$_mi" 2>/dev/null; then return 0; fi
  printf '%s' "$_mp"
  return 1
}

# NVIDIAのnvidia-smiの場所（WSL2ではWindowsのドライバが /usr/lib/wsl/lib に置く）。なければ失敗
nvidia_smi_cmd() {
  if command -v nvidia-smi >/dev/null 2>&1; then
    printf 'nvidia-smi'
    return 0
  fi
  [ "${IS_WSL:-0}" -eq 1 ] || return 1
  _n=${INSTALL_WSL_LIB:-/usr/lib/wsl/lib}/nvidia-smi
  [ -x "$_n" ] || return 1
  printf '%s' "$_n"
}

# --- Tailscale --------------------------------------------------------------

# tailscaleのコマンド。Windows（WSL2）では、distroの中ではなくWindows側のtailscale.exeを使う
tailscale_cmd() {
  if command -v tailscale >/dev/null 2>&1; then
    printf 'tailscale'
    return 0
  fi
  [ "${IS_WSL:-0}" -eq 1 ] || return 1
  _t=${INSTALL_TAILSCALE_EXE:-/mnt/c/Program Files/Tailscale/tailscale.exe}
  [ -x "$_t" ] || return 1
  printf '%s' "$_t"
}

# このマシンのLANのアドレス（IPv4。外へ出るときの送り元）。分からなければ失敗
lan_address() {
  _a=$(ip -4 route get 192.0.2.1 2>/dev/null </dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n 1)
  [ -n "$_a" ] || _a=$(hostname -I 2>/dev/null </dev/null | awk '{ print $1 }')
  case "$_a" in
    '' | 127.*) return 1 ;;
  esac
  printf '%s' "$_a"
}

# tailscale status --jsonの出力（tailscaleのコマンドがなければ失敗）
tailscale_status_json() {
  _tj=$(tailscale_cmd) || return 1
  "$_tj" status --json 2>/dev/null </dev/null | tr -d '\r'
}

# Tailscaleの状態（BackendState。Running / NeedsLogin / Stopped など）。取れなければ空
tailscale_backend_state() {
  tailscale_status_json | sed -n 's/.*"BackendState"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1
}

# ログイン済みで接続していれば成功
tailscale_running() {
  [ "$(tailscale_backend_state || true)" = Running ]
}

# tailnetのHTTPS証明書（MagicDNSとHTTPS証明書）が有効なら成功。status --jsonのCertDomainsが空（nullや[]）なら失敗
tailscale_https_ready() {
  _cd=$(tailscale_status_json | tr -d ' \t\n' | sed -n 's/.*"CertDomains":\[\([^]]*\)\].*/\1/p')
  [ -n "$_cd" ]
}

# このマシンのTailscaleの名前（末尾のドットなし）。ログイン済みで接続していなければ失敗。Tailscaleは、HTTPSで外から開く道の1つ
# （tailscale serve）として利用できるようにする。利用者の識別には使わない（docs/design/plain-server.md §3）
tailscale_dnsname() {
  tailscale_running || return 1
  name=$(tailscale_status_json | sed -n 's/.*"DNSName"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
  name=${name%.}
  [ -n "$name" ] || return 1
  printf '%s' "$name"
}

# --- compose.local.ymlの生成 ------------------------------------------------

# 入力（グローバル）：USE_DVB（yes/no）、USE_NODES（「パス メジャー番号」の行）、USE_CARD（yes/no）
# 項目の並びを固定する。並びが変わるとComposeのconfig-hashが変わり、全録の作り直しの判定に引っかかる
# （volumesはdvb → usb、device_cgroup_rulesは212 → 動的な番号（小さい順）→ 189）
render_service() {
  svc=$1 with_card=$2
  printf '  %s:\n' "$svc"
  if [ -n "$USE_NODES" ]; then
    printf '    devices:\n'
    printf '%s\n' "$USE_NODES" | awk 'NF { printf "      - %s:%s\n", $1, $1 }'
  fi
  if [ "$USE_DVB" = yes ] || [ "$with_card" = yes ]; then
    printf '    volumes:\n'
    [ "$USE_DVB" != yes ] || printf '      - /dev/dvb:/dev/dvb\n'
    [ "$with_card" != yes ] || printf '      - /dev/bus/usb:/dev/bus/usb\n'
  fi
  printf '    device_cgroup_rules:\n'
  [ "$USE_DVB" != yes ] || printf "      - 'c 212:* rmw'\n"
  if [ -n "$USE_NODES" ]; then
    printf '%s\n' "$USE_NODES" | awk 'NF { print $2 }' | sort -n -u | grep -vx -e 212 -e 189 | awk '{ printf "      - '"'"'c %s:* rmw'"'"'\n", $1 }' || true
  fi
  [ "$with_card" != yes ] || printf "      - 'c 189:* rmw'\n"
}

# 変換と再生のworkerに、NVIDIAのGPUのデバイスを devices: で渡す。入力（グローバル）：USE_NVIDIA_NODES（パスの行）
render_nvidia_worker() {
  printf '  worker:\n'
  printf '    devices:\n'
  printf '%s\n' "$USE_NVIDIA_NODES" | awk 'NF { printf "      - %s:%s\n", $1, $1 }'
}

render_compose_local() {
  printf '%s\n' \
    '# Miruneのインストーラーが生成しました。手動で編集しないでください。' \
    '# 再作成する：./install/install.sh --regenerate-compose（チューナーとカードリーダーの定義が変更されると全録の再作成が必要です。反映は ./update/update.sh）'
  tuner=no
  if [ "$USE_DVB" = yes ] || [ -n "$USE_NODES" ]; then tuner=yes; fi
  gpu=no
  if [ -n "${USE_NVIDIA_NODES-}" ]; then gpu=yes; fi
  if [ "$tuner" = no ] && [ "$USE_CARD" != yes ] && [ "$gpu" = no ]; then
    printf 'services: {}\n'
    return 0
  fi
  printf 'services:\n'
  if [ "$tuner" = yes ] || [ "$USE_CARD" = yes ]; then
    render_service mirakc-a "$USE_CARD"
  fi
  # 予約・視聴（B）にもチューナーを渡す（Bが使うのは用途が予約・視聴のチューナーのみ。カードリーダーは渡さない）
  if [ "$tuner" = yes ]; then
    render_service mirakc-b no
  fi
  # worker（変換と再生）。mirakc-aのconfig-hashには影響しない（全録の作り直しにならない）
  if [ "$gpu" = yes ]; then
    render_nvidia_worker
    # 音声の文字起こし（asr）にも同じ明記を渡す（daemon-reloadでGPUを見失わないため）。profileが無効なら何も起きない
    if [ "${A_ASR-no}" = yes ]; then render_nvidia_worker | sed 's/^  worker:$/  asr:/'; fi
  fi
}

# 検出の結果の控え（.install-state/devices.txt）
render_devices_txt() {
  printf 'dvb=%s\n' "${DET_DVB:-no}"
  printf 'card-reader=%s\n' "${DET_CARD:-no}"
  printf '%s\n' "${DET_NODES-}" | awk 'NF { printf "node %s %s\n", $1, $2 }'
  printf '%s\n' "${DET_NVIDIA_NODES-}" | awk 'NF { printf "nvidia-node %s\n", $1 }'
}

# --- .envの編集 ------------------------------------------------------------
# 作業用のファイルを直接書き換える。値は環境変数でawkに渡す（記号を解釈させない）

# $1=ファイル $2=キー。値（なければ空）
env_get() {
  [ -f "$1" ] || return 0
  sed -n "s/^$2=//p" "$1" | tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}

env_has() {
  [ -f "$1" ] && grep -q "^$2=" "$1"
}

# $1=ファイル $2=キー $3=値 $4=初めて書くときの注釈（任意）
env_put() {
  if env_has "$1" "$2"; then
    K=$2 V=$3 awk 'BEGIN { k = ENVIRON["K"]; v = ENVIRON["V"]; done = 0 }
      index($0, k "=") == 1 { if (!done) { print k "=" v; done = 1 } next }
      { print }' "$1" >"$1.new" && mv "$1.new" "$1"
  else
    if [ -n "${4-}" ]; then
      [ ! -s "$1" ] || printf '\n' >>"$1"
      printf '# %s\n' "$4" >>"$1"
    fi
    printf '%s=%s\n' "$2" "$3" >>"$1"
  fi
}

# $1=ファイル $2=キー。そのキーの行を消す
env_drop() {
  env_has "$1" "$2" || return 0
  K=$2 awk 'BEGIN { k = ENVIRON["K"] } index($0, k "=") != 1 { print }' "$1" >"$1.new" && mv "$1.new" "$1"
}

# $1=ファイル $2=profile名。COMPOSE_PROFILESに足す（すでにあれば何もしない）
profile_add() {
  _cur=$(env_get "$1" COMPOSE_PROFILES)
  case ",$_cur," in
    *",$2,"*) ;;
    *) env_put "$1" COMPOSE_PROFILES "${_cur:+$_cur,}$2" ;;
  esac
}

# $1=ファイル $2=profile名。COMPOSE_PROFILESから外す（なくなればキーごと消す）
profile_drop() {
  _cur=$(env_get "$1" COMPOSE_PROFILES)
  case ",$_cur," in
    *",$2,"*)
      _rest=$(printf '%s' "$_cur" | tr ',' '\n' | grep -vx "$2" | paste -s -d, - || true)
      if [ -n "$_rest" ]; then env_put "$1" COMPOSE_PROFILES "$_rest"; else env_drop "$1" COMPOSE_PROFILES; fi
      ;;
  esac
}

# 既定と同じ値は書かない（すでに書いてあるときは値を更新する）。$1=ファイル $2=キー $3=値 $4=既定値 $5=注釈
env_put_opt() {
  if [ "$3" = "$4" ] && ! env_has "$1" "$2"; then return 0; fi
  env_put "$1" "$2" "$3" "${5-}"
}

# 既存の .envから、質問の鍵ごとの現在の値を「KEY=VALUE」で出す
existing_answers() {
  [ -f "$1" ] || return 0
  for pair in DATA_DIR:MIRUNE_DATA_DIR DB_DIR:MIRUNE_DB_DIR RING_ROOT:MIRUNE_RING_ROOT ARCHIVE_ROOT:MIRUNE_ARCHIVE_ROOT \
    BACKUP_ROOT:MIRUNE_BACKUP_ROOT ALLOW_BACKUP_SAME_DISK:MIRUNE_ALLOW_BACKUP_SAME_DISK WORK_ROOT:MIRUNE_WORK_ROOT HLS_ROOT:MIRUNE_HLS_ROOT EXPORT_ROOT:MIRUNE_EXPORT_ROOT WORKER_NAME:MIRUNE_WORKER_NAME; do
    k=${pair%%:*}
    v=$(env_get "$1" "${pair#*:}")
    [ -z "$v" ] || printf '%s=%s\n' "$k" "$v"
  done
  case $(env_get "$1" MIRUNE_WORKER_FLAVOR) in
    nvidia) printf 'GPU=nvidia\n' ;;
    intel) printf 'GPU=intel\n' ;;
    amd) printf 'GPU=amd\n' ;;
    cpu) printf 'GPU=none\n' ;;
  esac
  # 音声の文字起こし：COMPOSE_PROFILESにasrがあるか（聞き直すときの既定は、いまの状態）
  case ",$(env_get "$1" COMPOSE_PROFILES)," in
    *,asr,*) printf 'ASR=yes\n' ;;
    *) printf 'ASR=no\n' ;;
  esac
  # 画面の待ち受けとポート。手順書どおり .env を手で書き換えたときは、その値が答えの控え（answers.env）より優先される
  # （書いていない項目は既定：LANから開く、ポート8730）
  printf 'HTTP_PORT=%s\n' "$(env_get "$1" MIRUNE_HTTP_PORT | grep . || echo 8730)"
  case "$(env_get "$1" MIRUNE_HTTP_ADDRESS)" in
    127.0.0.1) printf 'LAN_ACCESS=no\n' ;;
    *) printf 'LAN_ACCESS=yes\n' ;;
  esac
}

# --- 新しいバージョンの取得元（docs/design/release-update.md §5.2） --------------
# 成功すると、REL_PROVIDER（github・gitlab）、REL_REPO、REL_BASE_URL（GitLabのみ）に入る

# $1=パス。2区切り以上で、各区切りが英数字と . _ -（. と .. は除く）
release_repo_valid() {
  case "$1" in
    */*) ;;
    *) return 1 ;;
  esac
  case "/$1/" in
    *//* | */./* | */../* | *[!A-Za-z0-9._/-]*) return 1 ;;
  esac
}

# $1=ホスト（ポート付きでもよい）
release_host_valid() {
  case "$1" in
    '' | *[!A-Za-z0-9.:-]*) return 1 ;;
  esac
}

# $1=provider $2=repo $3=base_url。形を確かめてREL_*に入れる
release_source_set() {
  release_repo_valid "$2" || return 1
  case "$1" in
    github)
      case "$2" in */*/*) return 1 ;; esac
      REL_BASE_URL=''
      ;;
    gitlab)
      case "$3" in https://?*) ;; *) return 1 ;; esac
      _rs_host=${3#https://}
      release_host_valid "${_rs_host%/}" || return 1
      REL_BASE_URL=${3%/}
      ;;
    *) return 1 ;;
  esac
  REL_PROVIDER=$1
  REL_REPO=$2
}

# $1=gitのoriginのURL。利用者名やトークンは取り除く。httpのURLと手元のパスは対象にしない
release_source_of_url() {
  case "$1" in
    https://*/* | ssh://*/*)
      _ru=${1#*://}
      _ru_host=${_ru%%/*}
      _ru_host=${_ru_host##*@}
      # sshのポートは、画面のURLのポートではないので外す
      case "$1" in ssh://*) _ru_host=${_ru_host%%:*} ;; esac
      _ru_path=${_ru#*/}
      ;;
    *://*) return 1 ;;
    *@*:*)
      _ru_host=${1%%:*}
      _ru_host=${_ru_host##*@}
      _ru_path=${1#*:}
      ;;
    *) return 1 ;;
  esac
  release_host_valid "$_ru_host" || return 1
  _ru_path=${_ru_path#/}
  _ru_path=${_ru_path%/}
  _ru_path=${_ru_path%.git}
  case $(printf '%s' "$_ru_host" | tr 'A-Z' 'a-z') in
    github.com | github.com:443 | ssh.github.com) release_source_set github "$_ru_path" '' ;;
    *) release_source_set gitlab "$_ru_path" "https://$_ru_host" ;;
  esac
}

# $1=deploy/RELEASE（リリースの成果物にのみ入る）
release_source_of_file() {
  [ -f "$1" ] || return 1
  release_source_set "$(env_get "$1" provider)" "$(env_get "$1" repo)" "$(env_get "$1" base_url)"
}

# $1=deployのディレクトリ。deploy/RELEASEがなければ、gitの木のoriginから推定する
release_source_of_tree() {
  if release_source_of_file "$1/RELEASE"; then return 0; fi
  [ -e "$1/../.git" ] || return 1
  _rt_url=$(repo_git "$1/.." config --get remote.origin.url) || return 1
  release_source_of_url "$_rt_url"
}

# 質問に出す、取得元の呼び方
release_source_label() {
  case "$REL_PROVIDER" in
    github) printf 'GitHubの%s' "$REL_REPO" ;;
    *) printf 'GitLabの%s/%s' "$REL_BASE_URL" "$REL_REPO" ;;
  esac
}

# 変更の一覧に出す値。秘密は出さない
env_show_value() {
  case "$1" in
    POSTGRES_PASSWORD) printf '（秘密の値のため表示しません）' ;;
    *) printf '%s' "$2" ;;
  esac
}

# --- 画面のウィザード（whiptail。docs/design/installer.md §21） ----------------------------------
# 端末で対話するとき、質問を矢印キーで選ぶ画面にする。whiptailがない、端末でない、--text、--yesのときは、
# 文字で1つずつ聞く（質問の中身と答えの決まりは同じ。askとask_yesの聞き方だけを差し替える）。
# 画面を出す前に表示した文（確認の結果、ディスクの一覧など）は画面に隠れるので、次の質問の前にまとめて見せる。

TUI=0
TUI_BUF=''
TUI_BACKTITLE='Miruneのインストール'

# $1=文字だけで聞く指定（--text）。画面を使うかを決める
tui_init() {
  TUI=0
  [ "${1:-0}" -eq 0 ] || return 0
  command -v whiptail >/dev/null 2>&1 || return 0
  if [ "${INSTALL_TUI-}" = 1 ]; then TUI=1; return 0; fi
  [ -t 0 ] && [ -t 1 ] || return 0
  # UTF-8でない端末（LANG=Cなど）では、画面の日本語が崩れるので文字で聞く
  [ "$(locale charmap 2>/dev/null)" = UTF-8 ] || return 0
  TUI=1
}

# 画面に出す前の文を控える（say、warnから呼ぶ）
tui_note() {
  [ "$TUI" -eq 1 ] || return 0
  TUI_BUF="$TUI_BUF$1
"
}

# 画面の大きさ（行 桁）。端末の大きさに合わせ、桁は100まで
tui_size() {
  _sz=$(stty size 2>/dev/null </dev/tty || true)
  _l=${_sz% *}
  _c=${_sz#* }
  case "$_l$_c" in '' | *[!0-9]*) _l=24 _c=80 ;; esac
  [ "$_c" -le 104 ] || _c=104
  printf '%s %s' "$((_l - 4))" "$((_c - 4))"
}

# whiptailを呼ぶ。答えは標準出力、画面は端末。戻り値はwhiptailのもの（0=決定、1=いいえ・キャンセル、255=Esc）
tui_run() {
  whiptail --backtitle "$TUI_BACKTITLE" --title "${CURRENT:-Mirune}" "$@" 3>&1 1>&2 2>&3
}

# 控えた文があれば、スクロールできる画面で見せてから消す
tui_flush() {
  [ -n "$TUI_BUF" ] || return 0
  _t=$TUI_BUF
  TUI_BUF=''
  # shellcheck disable=SC2046 # 行と桁の2つに分ける
  tui_run --scrolltext --ok-button '次へ' --msgbox "$_t" $(tui_size) || tui_cancelled
}

tui_cancelled() {
  TUI=0
  FINISHED=1
  die 'キャンセルしたため、インストールを中止しました。同じコマンドをもう一度実行すると、続きから開始します。'
}

# 質問の文の終わりの「（a / b）」の書き添えは、画面では選択肢と重なるので外す
# （Cのロケールでも動くよう、選択肢の書き方（英小文字と / ）だけを見る）
tui_text() {
  printf '%s' "$1" | sed -e 's/（[a-z]*＝.*）$//' -e 's/（[a-z]* \/ [a-z /]*）$//' \
    -e 's/（yes \/ no。/（/' -e 's/。yes \/ no）$/）/'
}

# 選択肢の説明（画面の項目の右に出す）。$1=鍵 $2=値
tui_choice_label() {
  case "$1:$2" in
    GPU:nvidia) printf 'NVIDIAのGPU（NVENC）' ;;
    GPU:intel) printf 'IntelのGPU（QSV）' ;;
    GPU:amd) printf 'AMDのGPU（VA-API）' ;;
    GPU:none) printf 'GPUを使用しない（変換はソフトウェアのみ）' ;;
    CARD_READER:yes) printf 'このマシンに接続している' ;;
    CARD_READER:no) printf '使用しない' ;;
    *) printf '%s' "$2" ;;
  esac
}

# 画面で1つ聞く。$1=鍵 $2=質問の文 $3=既定値 $4=種類。答えをREPLYに入れる
tui_ask() {
  tui_flush
  _txt=$(tui_text "$2")
  # shellcheck disable=SC2046
  set -- "$1" "$_txt" "$3" "$4" $(tui_size)
  case "$4" in
    yesno)
      _d=''
      [ "$3" = yes ] || _d=--defaultno
      # shellcheck disable=SC2086
      if tui_run --yes-button 'はい' --no-button 'いいえ' $_d --yesno "$2" "$5" "$6"; then
        REPLY=yes
      else
        [ "$?" -eq 1 ] || tui_cancelled
        REPLY=no
      fi
      ;;
    choice:* | cardplace)
      if [ "$4" = cardplace ]; then _vals='yes no'; else _vals=$(printf '%s' "${4#choice:}" | tr '/' ' '); fi
      _n=0
      _items=''
      for _v in $_vals; do
        _n=$((_n + 1))
        _items="$_items $(sq "$_v") $(sq "$(tui_choice_label "$1" "$_v")")"
      done
      REPLY=$(eval "tui_run --ok-button '決定' --cancel-button 'キャンセル' --default-item $(sq "$3") --menu $(sq "$2") $5 $6 $_n $_items") ||
        tui_cancelled
      ;;
    *)
      REPLY=$(tui_run --ok-button '決定' --cancel-button 'キャンセル' --inputbox "$2" 12 "$6" "$3") || tui_cancelled
      ;;
  esac
}

# 文で示すだけの画面（$1=文）。控えた文があれば、その前に置いて一緒に見せる
tui_message() {
  [ "$TUI" -eq 1 ] || return 0
  if [ -n "$TUI_BUF" ]; then TUI_BUF="$1

$TUI_BUF"; else TUI_BUF="$1
"; fi
  tui_flush
}

# --- 質問 -------------------------------------------------------------------

PRESETS=''
SAVED=''
PROMPT=1
ANSWER=''

# $1=種類 $2=値。正しければANSWERに正規化した値を入れて成功
validate_answer() {
  case "$1" in
    path)
      valid_path "$2" || return 1
      ANSWER=$2
      ;;
    yesno)
      ANSWER=$(norm_yesno "$2") || return 1
      ;;
    cardplace)
      ANSWER=$(norm_yesno "$2") || return 1
      ;;
    name)
      case "$2" in
        '' | *[!A-Za-z0-9._-]*) return 1 ;;
      esac
      ANSWER=$2
      ;;
    user)
      id -u "$2" >/dev/null 2>&1 </dev/null || return 1
      ANSWER=$2
      ;;
    port)
      valid_port "$2" || return 1
      ANSWER=$2
      ;;
    number)
      case "$2" in
        '' | *[!0-9]*) return 1 ;;
      esac
      ANSWER=$2
      ;;
    ipv4)
      printf '%s\n' "$2" | grep -qxE '([0-9]{1,3}\.){3}[0-9]{1,3}' || return 1
      ANSWER=$2
      ;;
    ipv4list)
      # IPv4のアドレスかCIDR（192.0.2.10、192.0.2.0/24）をカンマ区切りで
      printf '%s\n' "$2" | grep -qxE '(([0-9]{1,3}\.){3}[0-9]{1,3}(/[0-9]{1,2})?)(,([0-9]{1,3}\.){3}[0-9]{1,3}(/[0-9]{1,2})?)*' || return 1
      ANSWER=$2
      ;;
    ctaddr)
      [ "$2" = dhcp ] || printf '%s\n' "$2" | grep -qxE '([0-9]{1,3}\.){3}[0-9]{1,3}/[0-9]{1,2}' || return 1
      ANSWER=$2
      ;;
    choice:*)
      case "/${1#choice:}/" in
        */"$2"/*) ANSWER=$2 ;;
        *) return 1 ;;
      esac
      ;;
  esac
}

# 入力の誤りの説明
validate_hint() {
  case "$1" in
    path) printf '/ で始まり、英数字と / . _ - @ + のみで入力してください。' ;;
    yesno) printf 'yesかnoで回答してください。' ;;
    cardplace) printf 'yes（このマシンに接続している）か、no（使用しない）で回答してください。' ;;
    name) printf '英数字と . _ - のみで入力してください。' ;;
    user) printf 'このマシンにあるユーザー名を入力してください。' ;;
    port) printf '1024〜65535の数字で入力してください。' ;;
    number) printf '数字で入力してください。' ;;
    ipv4) printf 'IPv4アドレス（192.0.2.1など）を入力してください。' ;;
    ipv4list) printf 'IPv4アドレス（192.0.2.10など）を入力してください。複数あるときは、カンマで区切ってください。' ;;
    ctaddr) printf 'dhcpか、192.0.2.20/24の形で入力してください。' ;;
    choice:*) printf '次のどれかで回答してください：%s' "$(printf '%s' "${1#choice:}" | tr '/' ' ')" ;;
  esac
}

# $1=鍵 $2=質問の文 $3=既定値 $4=種類。結果はA_<鍵> に入る。
# 値の決まり方：--setと --answersの指定 > いまの .envと前回の答え > 既定値。
# 指定のないものを対話で聞くか（PROMPT=1）、既定値のまま進むか（--yes、インストール済みの環境）はPROMPTによる
ask() {
  key=$1 text=$2 default=$3 kind=${4-path}
  preset=$(kv_get "$PRESETS" "$key")
  if [ -n "$preset" ]; then
    validate_answer "$kind" "$preset" || die "${key}の指定が正しくありません（$preset）。$(validate_hint "$kind")"
  else
    saved=$(kv_get "$SAVED" "$key")
    [ -z "$saved" ] || default=$saved
    if [ "$PROMPT" -eq 1 ]; then
      tries=0
      while :; do
        if [ "$TUI" -eq 1 ]; then
          tui_ask "$key" "$text" "$default" "$kind"
          if validate_answer "$kind" "$REPLY"; then break; fi
          TUI_BUF="$(validate_hint "$kind")
"
          tries=$((tries + 1))
          [ "$tries" -lt 3 ] || die '回答が正しくないまま3回になったため停止します。'
          continue
        fi
        if [ "$kind" = yesno ]; then
          if [ "$default" = yes ]; then hint='Y/n'; else hint='y/N'; fi
        else
          hint=$default
        fi
        printf '%s [%s] ' "$text" "$hint"
        reply=''
        read -r reply || die '入力が閉じられています。質問に回答せずに進めるには --yesを指定してください。'
        [ -n "$reply" ] || reply=$default
        if validate_answer "$kind" "$reply"; then break; fi
        say "  $(validate_hint "$kind")"
        tries=$((tries + 1))
        [ "$tries" -lt 3 ] || die '回答が正しくないまま3回になったため停止します。'
      done
    else
      validate_answer "$kind" "$default" || die "${key}の既定値が正しくありません（$default）。--set $key=値 で指定してください。"
    fi
  fi
  eval "A_$key=\$ANSWER"
  log_raw "答え：$key=$ANSWER"
}

# --answersのファイルを読む。秘密の鍵は警告して無視する
load_answers_file() {
  [ -f "$1" ] || die "回答のファイルが見つかりません：$1"
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      '' | '#'*) continue ;;
    esac
    k=${line%%=*}
    v=${line#*=}
    case "$k" in
      POSTGRES_PASSWORD*)
        warn '回答のファイルに秘密の値（POSTGRES_PASSWORD）が記述されています。無視します（秘密の値は自動で作成します）。'
        continue
        ;;
    esac
    add_preset "$k" "$v"
  done <"$1"
}

# $1=鍵 $2=値
add_preset() {
  case " $RETIRED_CARD_KEYS " in
    *" $1 "*)
      warn "$1 は、LAN越しのカードリーダーの廃止で質問から外れたため無視します。カードリーダーは、チューナーPCかこのマシンに接続してください。"
      return 0
      ;;
  esac
  case " $RETIRED_KEYS " in
    *" $1 "*)
      warn "$1 は、質問から外れたため無視します。予約録画のソフトを使用するかは、初期設定の画面で決定します（コンテナはいつも準備します）。"
      return 0
      ;;
  esac
  case " $ANSWER_KEYS $SETUP_KEYS " in
    *" $1 "*) ;;
    *) die "知らない質問の鍵です：$1（指定できる鍵：$ANSWER_KEYS $SETUP_KEYS）" ;;
  esac
  if [ "$1" = CUSTOM_TUNER_COMMAND ]; then
    case "$2" in
      yes | no) ;;
      *) die "CUSTOM_TUNER_COMMANDの指定が正しくありません（$2）。yes か no で指定してください。" ;;
    esac
  fi
  PRESETS="$PRESETS$1=$2
"
}

# --- DockerとNVIDIA Container Toolkitを入れる（docs/design/installer.md §14） -----------------------

# 管理者の権限で実行する（rootならそのまま）。実行するコマンドを表示する
run_priv() {
  if [ "$(id -u)" -eq 0 ]; then
    say "  実行：$*"
    "$@"
  else
    say "  実行：sudo $*"
    sudo "$@"
  fi
}

# $1=/etc などのパス。試験の前置き（INSTALL_FS_ROOT）を付ける
fs_path() {
  printf '%s%s' "${INSTALL_FS_ROOT-}" "$1"
}

# $1=文字列。shの単一引用符でくくる（実行し直すときの引数）
sq() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

# 入っているdebパッケージなら成功
pkg_installed() {
  command -v dpkg-query >/dev/null 2>&1 || return 1
  dpkg-query -W -f='${Status}' "$1" 2>/dev/null </dev/null | grep -q 'install ok installed'
}

# $1=鍵。/etc/os-release の値（引用符を外す）
os_release_value() {
  sed -n "s/^$1=//p" "${INSTALL_OS_RELEASE:-/etc/os-release}" 2>/dev/null | tr -d '"' | head -n 1
}

# Docker公式のaptリポジトリの「OS 名前」（ubuntu noble、debian bookworm など）を出す。
# 対象（UbuntuのLTSとDebian 12以降）でなければ失敗。ID_LIKEだけがubuntuの派生は対象にしない
docker_repo_target() {
  _id=$(os_release_value ID)
  _ver=$(os_release_value VERSION_ID)
  case "$_id" in
    ubuntu)
      case "$_ver" in
        [0-9][0-9].04) ;;
        *) return 1 ;;
      esac
      _yy=${_ver%%.*}
      _yy=${_yy#0}
      [ $((_yy % 2)) -eq 0 ] || return 1
      _code=$(os_release_value UBUNTU_CODENAME)
      ;;
    debian)
      case "$_ver" in
        '' | *[!0-9]*) return 1 ;;
      esac
      [ "$_ver" -ge 12 ] || return 1
      _code=''
      ;;
    *) return 1 ;;
  esac
  [ -n "$_code" ] || _code=$(os_release_value VERSION_CODENAME)
  case "$_code" in
    '' | *[!a-z0-9]*) return 1 ;;
  esac
  printf '%s %s\n' "$_id" "$_code"
}

# Dockerとぶつかるパッケージ（Docker公式のcontainerd.ioがこれらを置き換える）のうち、入っているものを空白で区切って出す
docker_conflicts() {
  for _p in docker.io docker-compose docker-compose-v2 podman-docker containerd runc; do
    if pkg_installed "$_p"; then printf ' %s' "$_p"; fi
  done
  return 0
}

# $1=ユーザー。dockerグループに入っていれば成功（グループの一覧。ログインし直す前でも入っていれば成功）
user_in_docker_group() {
  id -nG "$1" 2>/dev/null </dev/null | tr ' ' '\n' | grep -qx docker
}

# いまのプロセスがdockerグループの権限を持っていれば成功（ログインし直す前は持っていない）
process_in_docker_group() {
  id -Gn 2>/dev/null </dev/null | tr ' ' '\n' | grep -qx docker
}

# $1=実行し直すスクリプト $2=その引数（sqでくくった並び）。一般のユーザーで、dockerグループに入っているが、
# ログインし直す前でDockerに接続できないとき、sg dockerで実行し直す（戻らない）。そうでなければ何もしない
reexec_in_docker_group() {
  [ "$(id -u)" -ne 0 ] && [ -z "${MIRUNE_INSTALL_REEXEC-}" ] || return 0
  command -v docker >/dev/null 2>&1 && command -v sg >/dev/null 2>&1 || return 0
  ! process_in_docker_group && user_in_docker_group "$(id -un)" || return 0
  ! docker info >/dev/null 2>&1 </dev/null || return 0
  say 'このユーザーはdockerグループに追加されていますが、再度ログインする前の状態です。グループの権限を付与して、再実行します。'
  exec sg docker -c "MIRUNE_INSTALL_REEXEC=group exec /bin/sh $(sq "$1")$2"
}

# $1=deployのディレクトリ。Miruneのイメージを1行ずつ出す：mirune-*と、Miruneのcomposeが使うイメージ（postgres、redisなど）のうち、
# いま存在するもの。Mirune以外のコンテナが使っているものは出さない。--formatの先頭の空白はDockerの版によって削られるため、字下げは付けない
mirune_images() {
  _all=$(docker image ls --format '{{.Repository}}:{{.Tag}}' 2>/dev/null </dev/null || true)
  _imgs=$(printf '%s\n' "$_all" | grep -E '^(.*/)?mirune-(web|worker|mirakc|asr):' || true)
  _others=$(docker ps -a --format '{{.Image}}|{{.Label "com.docker.compose.project"}}' 2>/dev/null </dev/null |
    awk -F'|' '$2 != "mirune" { print $1 }' || true)
  if [ -f "$1/compose.yml" ]; then
    _ci=$(cd "$1" && docker compose --profile '*' config --images 2>/dev/null </dev/null || true)
    for _i in $_ci; do
      docker image inspect "$_i" >/dev/null 2>&1 </dev/null || continue
      if printf '%s\n' "$_others" | grep -qxF -- "$_i"; then continue; fi
      _imgs="$_imgs
$_i"
    done
  fi
  printf '%s\n' "$_imgs" | awk 'NF && !seen[$0]++'
}

# PCIにNVIDIAの表示のデバイス（vendor 0x10de、class 0x03xxxx）があれば成功。ドライバがなくても見える
nvidia_pci_present() {
  for _d in "$(sys_path /sys/bus/pci/devices)"/*; do
    [ -f "$_d/vendor" ] || continue
    [ "$(cat "$_d/vendor" 2>/dev/null)" = 0x10de ] || continue
    case "$(cat "$_d/class" 2>/dev/null)" in
      0x03*) return 0 ;;
    esac
  done
  return 1
}

# $1=PCIのベンダー（Intelは0x8086、AMDは0x1002）。そのベンダーのGPUが付いたレンダーノードのうち、/dev/dri にもあるものの
# 最初の名前（renderD128など）を出す。なければ何も出さない（成功で返る）。
# /sys/class/drm/renderD*/device/vendor を読む。レンダーノードはカーネルのドライバーが付いたGPUにだけできるので、
# ドライバーの有無も兼ねて見える。仮想のGPU（virtio-gpuの0x1af4など）はどちらにも当たらない（/dev/driの有無だけでは見分けられない）
find_gpu_render_node() {
  for _n in "$(sys_path /sys/class/drm)"/renderD*; do
    [ -f "$_n/device/vendor" ] || continue
    [ "$(cat "$_n/device/vendor" 2>/dev/null)" = "$1" ] || continue
    [ -e "$(dev_path /dev/dri)/${_n##*/}" ] || continue
    printf '%s\n' "${_n##*/}"
    return 0
  done
  return 0
}

# /dev/dri のレンダーノード（renderD*）の数
count_render_nodes() {
  _c=0
  for _n in "$(dev_path /dev/dri)"/renderD*; do
    [ -e "$_n" ] && _c=$((_c + 1))
  done
  printf '%s\n' "$_c"
}

# システムのディレクトリ（持ち主を変えない。消さない）なら成功
is_protected() {
  _p=$1
  while [ "$_p" != / ] && [ "${_p%/}" != "$_p" ]; do _p=${_p%/}; done
  case "$_p" in
    / | /bin | /boot | /dev | /etc | /home | /lib | /lib64 | /media | /mnt | /opt | /proc | /root | /run | /sbin | /srv | /sys | /tmp | /usr | /var | /var/lib | /var/lib/docker | /mnt/wsl | /mnt/[a-z])
      return 0
      ;;
  esac
  [ "$_p" = "${HOME-}" ] && return 0
  return 1
}

# $1=ディレクトリ $2=uid $3=gid $4=ユーザー名。そのユーザーが、下にディレクトリを作れれば成功（持ち主・グループ・ほかの書き込みと実行の権限）
dir_writable_by() {
  _st=$(stat -c '%u %g %a' "$1" 2>/dev/null </dev/null) || return 0
  # shellcheck disable=SC2086 # 「uid gid 権限」を分ける
  set -- "$1" "$2" "$3" "$4" $_st
  _mode=$7
  while [ "${#_mode}" -gt 3 ]; do _mode=${_mode#?}; done
  while [ "${#_mode}" -lt 3 ]; do _mode=0$_mode; done
  _u=${_mode%??}
  _g=${_mode#?}
  _g=${_g%?}
  _o=${_mode#??}
  if [ "$5" = "$2" ]; then
    _bits=$_u
  elif [ "$6" = "$3" ] || id -G "$4" 2>/dev/null </dev/null | tr ' ' '\n' | grep -qx "$6"; then
    _bits=$_g
  else
    _bits=$_o
  fi
  [ $((_bits & 3)) -eq 3 ]
}

# $1=一時ファイル $2=置き場（/etc/... の形） $3=権限。管理者の権限で置く（親のディレクトリも作る）
put_system_file() {
  run_priv install -D -m "$3" "$1" "$(fs_path "$2")"
}

apt_run() {
  run_priv env DEBIAN_FRONTEND=noninteractive apt-get "$@" </dev/null
}

SETUP_MARK='# Miruneのインストーラーが置きました（docs/design/installer.md §14）'

# Docker公式のaptリポジトリを登録する（登録済みなら何もしない）。$1=OS $2=名前
setup_docker_repo() {
  for _f in docker.list docker.sources; do
    if grep -qs 'download.docker.com' "$(fs_path "/etc/apt/sources.list.d/$_f")"; then
      say '  Dockerの配布元は、登録されています。'
      return 0
    fi
  done
  _key=$(mktemp)
  _list=$(mktemp)
  if ! curl -fsSL "https://download.docker.com/linux/$1/gpg" >"$_key" </dev/null || [ ! -s "$_key" ]; then
    rm -f "$_key" "$_list"
    die 'Dockerの配布元の鍵を取得できませんでした。インターネットに接続されているか確認してください。'
  fi
  printf '%s\ndeb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/%s %s stable\n' \
    "$SETUP_MARK" "$1" "$2" >"$_list"
  put_system_file "$_key" /etc/apt/keyrings/docker.asc 0644 || die 'Dockerの配布元の鍵を配置できませんでした。'
  put_system_file "$_list" /etc/apt/sources.list.d/docker.list 0644 || die 'Dockerの配布元を登録できませんでした。'
  rm -f "$_key" "$_list"
  say '  Dockerの配布元を登録しました。'
}

# NVIDIA公式のaptリポジトリを登録する（登録済みなら何もしない）
setup_nvidia_repo() {
  if [ -f "$(fs_path /etc/apt/sources.list.d/nvidia-container-toolkit.list)" ]; then
    say '  NVIDIAの配布元は、登録されています。'
    return 0
  fi
  _key=$(mktemp)
  _list=$(mktemp)
  if ! curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey </dev/null | gpg --dearmor >"$_key" || [ ! -s "$_key" ]; then
    rm -f "$_key" "$_list"
    die 'NVIDIAの配布元の鍵を取得できませんでした。インターネットに接続されているか確認してください。'
  fi
  if ! { printf '%s\n' "$SETUP_MARK" &&
    curl -fsSL https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list </dev/null |
    sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g'; } >"$_list" ||
    ! grep -q '^deb ' "$_list"; then
    rm -f "$_key" "$_list"
    die 'NVIDIAの配布元の一覧を取得できませんでした。インターネットに接続されているか確認してください。'
  fi
  put_system_file "$_key" /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg 0644 || die 'NVIDIAの配布元の鍵を配置できませんでした。'
  put_system_file "$_list" /etc/apt/sources.list.d/nvidia-container-toolkit.list 0644 || die 'NVIDIAの配布元を登録できませんでした。'
  rm -f "$_key" "$_list"
  say '  NVIDIAの配布元を登録しました。'
}

# 新しく入れるDockerに、live-restoreの設定を置く（すでにあれば触らない）
write_daemon_json() {
  if [ -f "$(fs_path /etc/docker/daemon.json)" ]; then
    say '  Dockerの設定（/etc/docker/daemon.json）は、すでにあるため変更しません。'
    return 0
  fi
  _dj=$(mktemp)
  printf '{\n  "live-restore": true\n}\n' >"$_dj"
  put_system_file "$_dj" /etc/docker/daemon.json 0644 || die 'Dockerの設定（live-restore）の書き込みに失敗しました。'
  rm -f "$_dj"
  say '  Dockerの設定（live-restore）を記述しました。'
}

# --- dockerの呼び出し --------------------------------------------------------
# stdinをdockerに渡さない（確認の入力を読み取られないように）

compose() { docker compose "$@" </dev/null; }
# 全録（プロファイルrecording）も対象にする
compose_all() { docker compose --profile '*' "$@" </dev/null; }

# --- 取得とビルド -----------------------------------------------------------
# ソースは利用者がgit cloneで取得し、イメージはその場でbuildする（docs/design/installer.md §1.2）

# cloneのdeploy/ の中で実行されているかの確認のみ（取得は利用者がgit cloneで済ませる）
fetch_sources() {
  [ -f "$DEPLOY_DIR/compose.yml" ] && [ -f "$DEPLOY_DIR/../pnpm-lock.yaml" ] && [ -f "$DEPLOY_DIR/web/Dockerfile" ]
}

# その場でビルドする。全録（mirakc-a）はprofile recordingなので名前を指して作る
build_or_pull_images() {
  BUILDX_NO_DEFAULT_ATTESTATIONS=1
  export BUILDX_NO_DEFAULT_ATTESTATIONS
  # イメージのラベルに入れる指紋。付けないと、次の更新で予約・視聴の仕組みが「違う」とみなされて再作成される
  MIRUNE_MIRAKC_BUILD_HASH=$(mirakc_build_hash "$DEPLOY_DIR/mirakc" || true)
  export MIRUNE_MIRAKC_BUILD_HASH
  # 画面に出すバージョン（webとworkerのイメージに焼き込む。compose.ymlのbuild.args）
  MIRUNE_APP_VERSION=$(app_version "$DEPLOY_DIR/.." || true)
  export MIRUNE_APP_VERSION
  compose build
  compose_all build mirakc-a
}

# 更新コマンドと同じ基準を記録する（最初の更新で「基準がないため判定できない」と出ないように）
record_baseline() {
  state=${UPDATE_STATE_DIR:-$DEPLOY_DIR/.update-state}
  cid=$(compose_all ps -aq mirakc-a 2>/dev/null | head -n 1 || true)
  fp=''
  if [ -n "$cid" ]; then
    img=$(docker inspect --format '{{.Image}}' "$cid" 2>/dev/null </dev/null || true)
    [ -z "$img" ] || fp=$(image_fingerprint "$img" || true)
  fi
  if [ -z "$fp" ]; then
    tag=$(compose_all config mirakc-a 2>/dev/null | awk '/^  [A-Za-z0-9._-]+:$/ { cur = $1 } cur == "mirakc-a:" && /^    image:/ { print $2; exit }' || true)
    [ -z "$tag" ] || fp=$(image_fingerprint "$tag" || true)
  fi
  record_files_baseline "$state" "$DEPLOY_DIR/mirakc" || return 1
  [ -n "$fp" ] || return 1
  record_image_baseline "$state" "$fp"
}

# --- インストール済みの環境の、いま使っている構成 -------------------------------------
# .envの値は古いことがある（手でCOMPOSE_FILEを渡していて、.envのMIRUNE_WORKER_FLAVORはcpuのまま、など）。
# 実際に動作している形を、動作しているコンテナ、環境変数、.envの順で調べる。
# 使うグローバル：HAVE_DOCKER、DEPLOY_DIR、ENV_FILE

RUN_FILES=''
RUN_SRC=none
RUN_FLAVOR=''
RUN_FLAVOR_SRC=''

# いま使っているcomposeファイルの重ね。RUN_FILESに絶対パスを1行ずつ、RUN_SRCに出どころ
# （label=動作しているコンテナのラベル、env=環境変数COMPOSE_FILE、dotenv=.envのCOMPOSE_FILE、none=不明）を入れる
running_stack() {
  RUN_FILES=''
  RUN_SRC=none
  if [ "${HAVE_DOCKER:-0}" -eq 1 ]; then
    cid=$(docker ps -a -q --filter label=com.docker.compose.project=mirune 2>/dev/null </dev/null | head -n 1 || true)
    if [ -n "$cid" ]; then
      lab=$(docker inspect --format '{{ index .Config.Labels "com.docker.compose.project.config_files" }}' "$cid" 2>/dev/null </dev/null || true)
      if [ -n "$lab" ]; then
        RUN_FILES=$(printf '%s\n' "$lab" | tr ',' '\n')
        RUN_SRC=label
        return 0
      fi
    fi
  fi
  list=${COMPOSE_FILE-}
  src='env'
  if [ -z "$list" ]; then
    list=$(env_get "$ENV_FILE" COMPOSE_FILE)
    src=dotenv
  fi
  [ -n "$list" ] || return 0
  RUN_FILES=$(printf '%s\n' "$list" | tr ':' '\n' | while IFS= read -r f; do
    if [ "${f#/}" != "$f" ]; then printf '%s\n' "$f"; else printf '%s\n' "$DEPLOY_DIR/$f"; fi
  done)
  RUN_SRC=$src
}

# 実際に動作しているworkerの変種（nvidia / intel / amd / cpu）をRUN_FLAVORに、その根拠をRUN_FLAVOR_SRCに入れる。
# 分からなければ空。先にrunning_stackを呼ぶこと
# RUN_FLAVORとRUN_FLAVOR_SRCは、install.shが読む
# shellcheck disable=SC2034
running_flavor() {
  RUN_FLAVOR=''
  RUN_FLAVOR_SRC=''
  if [ "${HAVE_DOCKER:-0}" -eq 1 ]; then
    wid=$(docker ps -a -q --filter label=com.docker.compose.project=mirune --filter label=com.docker.compose.service=worker 2>/dev/null </dev/null | head -n 1 || true)
    if [ -n "$wid" ]; then
      img=$(docker inspect --format '{{.Config.Image}}' "$wid" 2>/dev/null </dev/null || true)
      case "${img##*:}" in
        nvidia | intel | amd | cpu)
          RUN_FLAVOR=${img##*:}
          RUN_FLAVOR_SRC='動作している変換の仕組みのイメージ'
          return 0
          ;;
      esac
    fi
  fi
  case "$RUN_SRC" in
    none) return 0 ;;
    label) RUN_FLAVOR_SRC='動作しているコンテナのcomposeファイルの重ね' ;;
    env) RUN_FLAVOR_SRC='環境変数COMPOSE_FILEの重ね' ;;
    dotenv) RUN_FLAVOR_SRC='.envのCOMPOSE_FILEの重ね' ;;
  esac
  case "$RUN_FILES" in
    *compose.nvidia.yml*) RUN_FLAVOR=nvidia ;;
    *compose.intel.yml*) RUN_FLAVOR=intel ;;
    *compose.amd.yml*) RUN_FLAVOR=amd ;;
    *) RUN_FLAVOR=cpu ;;
  esac
}

# $1=envファイル（なければ空） $2=composeファイルの絶対パス（1行ずつ）。mirakc-aのconfig-hashを出す。
# mirakc-aはprofile recordingなので、プロファイルを有効にして調べる。出せなければ何も出さない
mirakc_a_hash() {
  _env=$1
  _list=$2
  set --
  while IFS= read -r _f; do
    [ -z "$_f" ] || set -- "$@" -f "$_f"
  done <<EOF
$_list
EOF
  [ "$#" -gt 0 ] || return 0
  [ -z "$_env" ] || set -- --env-file "$_env" "$@"
  docker compose --project-directory "$DEPLOY_DIR" --profile recording "$@" config --hash mirakc-a 2>/dev/null </dev/null |
    awk '$1 == "mirakc-a" { print $2 }' | head -n 1
}

# --- このマシンのチューナーの確認と局の検出（ISDBScanner。docs/design/isdb-scanner.md §3） ---

# mirakcのイメージのscan.shを、起動の前に1回だけ流す。$1=list（チューナーの一覧。選局しない）かscan（局の検出。約6分）。
# デバイスは、compose.local.ymlの渡し方がそのまま効く。結果は状態ディレクトリ（$A_DATA_DIR/mirakc-a/isdb-scan.d/）に残る
# （Miruneには自動で登録しない。ブラウザの初期設定が最初の値に使う）。
# チューナーPC（tuner-pc.sh）は、ISDB_SERVICE、ISDB_DIR、ISDB_LNB（1なら給電）を指定する
isdb_run() {
  compose_all run --rm --no-deps -T ${ISDB_LNB:+-e ISDB_LNB=1} --entrypoint sh "${ISDB_SERVICE:-mirakc-a}" /usr/local/lib/mirune/scan.sh "$1"
}

# 結果の置き場
isdb_dir() {
  printf '%s' "${ISDB_DIR:-$A_DATA_DIR/mirakc-a/isdb-scan.d}"
}

# 結果の欄（$1=鍵）。なければ空
isdb_result_get() {
  sed -n "s/^$1=//p" "$(isdb_dir)/result" 2>/dev/null | head -n 1
}

# 一覧に出たチューナーの行（Chardev / V4L-DVB）
isdb_tuner_lines() {
  grep -E '^ +\[(Chardev|V4L-DVB)\] ' "$(isdb_dir)/tuners.txt" 2>/dev/null | sed 's/^ *//; s/ *$//' || true
}

# このマシンのチューナーを使う指定で、チューナーのデバイスが見つかっているか（確認と検出の前提）
isdb_applicable() {
  [ "${A_LOCAL_TUNERS-no}" = yes ] && { [ "${DET_DVB-no}" = yes ] || [ -n "${DET_NODES-}" ]; }
}

# チューナーの一覧を取り、見つかった行を表示する（見つかった行はISDB_TUNERSに入る）。
# 見つからない・取れないときは、止めずに警告して進む
isdb_check_tuners() {
  if isdb_run list; then
    ISDB_TUNERS=$(isdb_tuner_lines)
    if [ -z "$ISDB_TUNERS" ]; then
      warn 'チューナーが見つかりませんでした。ドライバーを導入したあとは、マシンの再起動が必要です。接続とドライバーを確認してから、./install/install.sh --regenerate-compose を実行し、ブラウザの初期設定でもう一度確認してください（手順書3.5）。'
    else
      say 'チューナーが見つかりました：'
      printf '%s\n' "$ISDB_TUNERS" | sed 's/^/  /'
    fi
  else
    ISDB_TUNERS=''
    warn 'チューナーを確認できませんでした。ブラウザの初期設定で、もう一度確認してください。'
  fi
}
