# mirakc A の entrypoint が使う関数（POSIX sh）。テストからも読み込む。
#
# 状態ディレクトリ（STATE_DIR）：
#   current/   いま使っている設定（config.yml、ring-plan.tsv）
#   previous/  1 つ前の設定。起動に失敗したときの戻し先
#   next/      coordinator か管理 CLI が置く次の設定。reload ファイルを置くと反映される
#   rejected/  反映に失敗して退けた設定
#   apply-result  最後の反映の結果（status=started|failed）
#   repair-<epoch>-<局>.result  記録（data-file）を立て直した結果。coordinator が読んで通知し、片づける
#   restart-<epoch>.result  mirakc を起こし直したこと（reason=reload|crash|start|update）。coordinator が読んで
#                全録に関わる出来事として記録し、片づける。update は更新のコマンド（deploy/update/update.sh）が置く
#   restart-pcscd  coordinator が置く「pcscd を起動し直す」要求（復号できない録画を見つけたとき）。entrypoint が受けて消す
#   .data-errors  いまの mirakc が出した、記録の異常のログ（続けて落ちたときの原因の見立てに使う）
#
# チューナー別のmirakcの形（全録用のチューナーごとに mirakc を 1 つ動かす。docs/design/timeshift-hot-change.md §4.4）では、さらに：
#   layout.tsv          動いているチューナー別のmirakcの一覧（1 行 1 チューナー別のmirakc：名前、ポート）
#   previous-layout.tsv 1 つ前のチューナー別のmirakcの一覧（直前の反映で戻すときに使う）
#   next/layout.tsv、next/shards/<名前>/config.yml・ring-plan.tsv  coordinator が置く次のチューナー別のmirakcの一覧と、チューナー別のmirakcごとの設定
#   shards/<名前>/      チューナー別のmirakcごとの状態ディレクトリ（current/、previous/、rejected/、epg/、.data-errors）
#   .run/<名前>.pid     チューナー別のmirakcの見張りの処理の pid（コンテナの起動のたびに消す）
#   .last-reload、.last-changed、.last-removed  直前の反映の記録（戻すときに使う。ROLLBACK_WINDOW を過ぎたら消す）
# チューナー別のmirakcの見張りが書く restart-*.result、repair-*.result は、根の状態ディレクトリ（RESULT_DIR）に置き、shard= を付ける。
#
# リングの data-file（<局>.json）の隣に置くもの：
#   <data>.bak.1 / .bak.2  検査に通った記録のバックアップ（新しい順）
#   <data>.broken-<日時>   壊れていたので退避した記録（5 つまで残す）

TAB="$(printf '\t')"

log() {
  printf '%s mirune-entrypoint: %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$*" >&2
}

# 置き場所の目印（docs/design/installer.md §17.2）。MIRUNE_STORAGE_MARKERSの種類のうち、このコンテナにつながっている
# 置き場所（STORAGE_ROOTの下のring、archive、backupのうち、ディレクトリのあるもの）で、有効な目印がないものを空白区切りで出す。
# 有効：.mirune-storage があり、MIRUNE_INSTALL_ID があれば install_id の行も一致する
missing_storage_markers() {
  _root="${STORAGE_ROOT:-/srv/mirune}"
  _out=''
  for _k in $(printf '%s' "${MIRUNE_STORAGE_MARKERS:-}" | tr ',' ' '); do
    case "$_k" in ring | archive | backup) ;; *) continue ;; esac
    [ -d "$_root/$_k" ] || continue
    _m="$_root/$_k/.mirune-storage"
    if [ ! -f "$_m" ] || { [ -n "${MIRUNE_INSTALL_ID:-}" ] && ! grep -qx "install_id=$MIRUNE_INSTALL_ID" "$_m" 2>/dev/null; }; then
      _out="$_out $_k"
    fi
  done
  # 全録の録画先の下に足した保存先（別のディスク）。coordinatorが目印を置いた保存先の一覧（sub-storage-markers）にあるものは、
  # その保存先の目印もなければ待つ（外れたディスクの代わりに、親のディスクの空のディレクトリへ録画を始めない）。
  # 一覧は全録のコンテナの中のパス（/srv/mirune/ring/…）。ringの下のものだけを見る
  # チューナー別のmirakcの見張りの中では STATE_DIR がチューナー別のmirakcの状態ディレクトリなので、根（RESULT_DIR）の一覧を見る
  _list="${RESULT_DIR:-${STATE_DIR:-/var/lib/mirakc}}/sub-storage-markers"
  if [ -f "$_list" ]; then
    while IFS= read -r _p; do
      case "$_p" in "$_root"/ring/*) ;; *) continue ;; esac
      _m="$_p/.mirune-storage"
      if [ ! -f "$_m" ] || { [ -n "${MIRUNE_INSTALL_ID:-}" ] && ! grep -qx "install_id=$MIRUNE_INSTALL_ID" "$_m" 2>/dev/null; }; then
        _out="$_out ${_p#"$_root"/}"
      fi
    done <"$_list"
  fi
  printf '%s' "${_out# }"
}

# 全録の録画先（ringと、その下に足した保存先）の目印がそろっていれば0。なければログに残して1を返す（ログはSTORAGE_LOG_INTERVALごと）。
# 起動したあとにディスクが外れると、マウント先の空のディレクトリ（親のディスク）にリングを作ってしまうため、リングを作る前に毎回確かめる
ring_storage_ready() {
  _miss=''
  for _k in $(missing_storage_markers); do
    case "$_k" in ring | ring/*) _miss="$_miss $_k" ;; esac
  done
  if [ -z "$_miss" ]; then
    RING_WAIT_LOGGED=0
    return 0
  fi
  _now=$(date +%s)
  if [ $((_now - ${RING_WAIT_LOGGED:-0})) -ge "${STORAGE_LOG_INTERVAL:-60}" ]; then
    log "${SHARD_NAME:+[$SHARD_NAME] }全録の録画先の目印がない（${_miss# }）。ディスクが戻るまでリングを作らずに待つ"
    RING_WAIT_LOGGED=$_now
  fi
  return 1
}

# $1=ファイル $2=バイト数。スパースファイルとして大きさを合わせる
set_size() {
  if command -v truncate >/dev/null 2>&1; then
    truncate -s "$2" "$1"
  else
    dd if=/dev/null of="$1" bs=1 seek="$2" count=0 2>/dev/null
  fi
}

file_size() {
  wc -c <"$1" | tr -d ' '
}

# ring-plan.tsv の各行（ts-file、data-file、大きさ、chunk-size、max-chunks）が使えるか。1 行でも変なら失敗。
# 後ろ 2 つは省ける（古い計画）。片方だけは使えない
validate_ring_plan() {
  [ -f "$1" ] || { log "ring-plan がない: $1"; return 1; }
  ok=0
  while IFS="$TAB" read -r ts data size cs mc extra; do
    case "$ts" in /*) ;; *) log "ts-file が絶対パスでない: $ts"; ok=1 ;; esac
    case "$data" in /*.json) ;; *) log "data-file が .json の絶対パスでない: $data"; ok=1 ;; esac
    case "$size" in ''|*[!0-9]*|0) log "大きさが正の整数でない: $ts $size"; ok=1 ;; esac
    if [ -n "$cs$mc" ]; then
      case "$cs" in ''|*[!0-9]*|0) log "chunk-size が正の整数でない: $ts $cs"; ok=1 ;; esac
      case "$mc" in ''|*[!0-9]*|0) log "max-chunks が正の整数でない: $ts $mc"; ok=1 ;; esac
    fi
    [ -z "$extra" ] || { log "列が多い: $ts"; ok=1; }
  done <"$1"
  return "$ok"
}

# 全録から外した局のリングを移す orphan/ を、誰でも消せるようにする。mirakc はコンテナの中で root として動くので、
# orphan/ は root 所有になるが、外した局の放送画質を期間が過ぎたあとに削除するのは Mirune の worker（root ではない）
# なので、書き込める権限が要る（ファイルを消すのに要るのはディレクトリへの書き込み。ファイルの所有者は関係ない）。
# リングの置き場は録画サーバーの中のディスクで、Tailscale の内側のみ。$1=orphan ディレクトリ
open_orphan_dir() {
  mkdir -p "$1"
  chmod 0777 "$1" 2>/dev/null || log "orphan のディレクトリの権限を変えられない: $1"
}

# $1=新しい計画 $2=前の計画（なくてもよい）。
# mirakc が起動する条件（ts-file は通常ファイルで、大きさが chunk-size × num-chunks ぴったり。
# data-file は通常ファイルで拡張子が .json）を満たす。mirakc を止めてから呼ぶこと。
prepare_ring() {
  new="$1"
  old="${2:-}"
  validate_ring_plan "$new" || return 1
  ring_storage_ready || return 1
  orphan_rings "$new" "$old"
  fill_ring "$new"
}

# 計画から外れた局のファイルは消さず、同じ場所の orphan/ に移す。$1=新しい計画 $2=前の計画（なくてもよい）。
# チューナー別のmirakcの形では、全チューナー別のmirakcの計画を合わせて渡す（チューナー別のmirakcの間を移る局は外れない）
orphan_rings() {
  new="$1"
  old="${2:-}"
  if [ -n "$old" ] && [ -f "$old" ]; then
    while IFS="$TAB" read -r ts data _size _cs _mc; do
      if ! cut -f1 "$new" | grep -Fxq -- "$ts"; then
        dir="$(dirname "$ts")"
        stamp="$(date +%s)"
        open_orphan_dir "$dir/orphan"
        for f in "$ts" "$data" "$data.bak.1" "$data.bak.2"; do
          if [ -e "$f" ]; then
            mv "$f" "$dir/orphan/$(basename "$f").$stamp"
            log "計画から外れたので orphan に移した: $f"
          fi
        done
      fi
    done <"$old"
  fi
}

# 計画のリングを、mirakc が起動できる形に揃える（ts-file の大きさ、data-file）。$1=計画
fill_ring() {
  while IFS="$TAB" read -r ts data size _cs _mc; do
    mkdir -p "$(dirname "$ts")" "$(dirname "$data")"
    # orphan/ の権限も直す（起動のたびに）
    if [ -d "$(dirname "$ts")/orphan" ]; then
      open_orphan_dir "$(dirname "$ts")/orphan"
    fi
    if [ ! -f "$ts" ] || [ "$(file_size "$ts")" != "$size" ]; then
      # 大きさが変わると data-file の記録と食い違って mirakc が起動しない。
      # data-file を消す（その局の未変換の番組は消える）
      if [ -e "$data" ]; then
        log "ts-file の大きさが変わるので data-file を消す: $data"
        rm -f "$data"
      fi
      # 古い大きさのバックアップは、戻しても mirakc が起動しないので、一緒に消す
      rm -f "$data.bak.1" "$data.bak.2" "$data.bak.tmp"
      set_size "$ts" "$size"
      log "ts-file を用意した: $ts ($size バイト)"
    fi
    # 空の data-file は「記録なし」として読まれる
    [ -f "$data" ] || : >"$data"
  done <"$1"
}

# 反映の結果を書く（coordinator が読む）。$1=started|failed $2=理由
write_result() {
  # 書きかけを読まれないよう、別名に書いてから置き換える
  printf 'status=%s\nat=%s\nmessage=%s\n' "$1" "$(date +%s)" "${2:-}" >"$STATE_DIR/.apply-result.tmp" &&
    mv -f "$STATE_DIR/.apply-result.tmp" "$STATE_DIR/apply-result"
}

# next/ を current/ に入れ替える。mirakc を止めてから呼ぶ。
# 成功したら 0、next/ がない・使えないなら 1（このとき current/ は変えない）
promote_next() {
  [ -f "$STATE_DIR/next/config.yml" ] || { log "next/config.yml がない"; return 1; }
  old=""
  [ -f "$STATE_DIR/current/ring-plan.tsv" ] && old="$STATE_DIR/current/ring-plan.tsv"
  if ! prepare_ring "$STATE_DIR/next/ring-plan.tsv" "$old"; then
    rm -rf "$STATE_DIR/rejected"
    mv "$STATE_DIR/next" "$STATE_DIR/rejected"
    write_result failed "ring-plan を使えない"
    return 1
  fi
  rm -rf "$STATE_DIR/previous"
  [ -d "$STATE_DIR/current" ] && mv "$STATE_DIR/current" "$STATE_DIR/previous"
  mv "$STATE_DIR/next" "$STATE_DIR/current"
  log "設定を入れ替えた"
  return 0
}

# 入れ替えた直後の設定で mirakc がすぐ落ちたとき、1 つ前の設定に戻す
rollback_to_previous() {
  [ -f "$STATE_DIR/previous/config.yml" ] || return 1
  rm -rf "$STATE_DIR/rejected"
  mv "$STATE_DIR/current" "$STATE_DIR/rejected"
  mv "$STATE_DIR/previous" "$STATE_DIR/current"
  # 前の設定に合わせてリングを戻す（大きさが違えば data-file を消して作り直す）
  prepare_ring "$STATE_DIR/current/ring-plan.tsv" "$STATE_DIR/rejected/ring-plan.tsv" || true
  write_result failed "mirakc が起動しなかったので 1 つ前の設定に戻した"
  log "1 つ前の設定に戻した"
}

# ---------------------------------------------------------------------------------------------
# 記録（data-file）の検査・バックアップ・立て直し
#
# mirakc は data-file を <path>.new に書いて fsync し、rename するので、書きかけでは壊れない。
# ただしディスクの不良などで中身が壊れると、起動時に "Failed to load records" で終了し、全局の録画が止まる。
# 中身が設定と食い違うと "INCONSISTENT: data-file may be broken" でも終了する。
# 起動のたびに検査し、壊れていればバックアップへ戻す。戻せなければ作り直して、録画の再開を優先する。
# ---------------------------------------------------------------------------------------------

have_jq() {
  command -v jq >/dev/null 2>&1 && return 0
  log "jq がないので、記録の検査とバックアップをしない"
  return 1
}

# 局の名前（data-file の拡張子を除いた名前。Mirune ではサービス ID）
station_of() {
  basename "$1" .json
}

# data-file が mirakc に読めるか。$1=ファイル $2=chunk-size $3=max-chunks $4=ts-file の大きさ（いずれも省ける）。
# 空のファイルは「記録なし」で正常（mirakc の仕様）。使えなければ 1 を返し、DATA_PROBLEM に理由を入れる。
# $2、$3 があれば、バックアップが今の設定のものかを確かめる（古い大きさの記録は mirakc が受け付けない）。
# $2、$3 がなく $4 だけあれば、ts-file の大きさ = chunk_size × (max_chunks + 1) になることを確かめる
# （古い計画のとき。num-reserves が 1 の計画だけを想定している）。
DATA_PROBLEM=""
data_file_ok() {
  DATA_PROBLEM=""
  [ -e "$1" ] || { DATA_PROBLEM="ファイルがない"; return 1; }
  [ -f "$1" ] || { DATA_PROBLEM="通常のファイルでない"; return 1; }
  [ "$(file_size "$1")" = 0 ] && return 0
  command -v jq >/dev/null 2>&1 || return 0
  problem="$(jq -rn --argjson cs "${2:-null}" --argjson mc "${3:-null}" --argjson size "${4:-null}" '
    [inputs] as $all
    | if ($all | length) != 1 then "JSON が 1 つだけではない"
      else $all[0]
        | if type != "object" then "JSON のオブジェクトでない"
          elif (.service | type) != "object" then "service がない"
          elif (.chunk_size | type) != "number" or .chunk_size <= 0 then "chunk_size がない"
          elif (.max_chunks | type) != "number" then "max_chunks がない"
          elif (.records | type) != "object" then "records がない"
          elif (.points | type) != "array" then "points がない"
          elif $cs != null and .chunk_size != $cs then "chunk_size が今の設定と違う"
          elif $mc != null and .max_chunks != $mc then "max_chunks が今の設定と違う"
          elif $cs == null and $size != null
               and (($size % .chunk_size) != 0 or ($size / .chunk_size - .max_chunks) != 1)
            then "ts-file の大きさと合わない"
          else empty end
      end' "$1" 2>/dev/null)"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    DATA_PROBLEM="JSON として読めない"
    return 1
  fi
  if [ -n "$problem" ]; then
    DATA_PROBLEM="$problem"
    return 1
  fi
  return 0
}

# 検査に通った data-file を、.bak.1（新）と .bak.2（古）へ回す。$1=data-file $2=chunk-size $3=max-chunks $4=大きさ。
# 空や、検査に通らないものは取らない（いまある良いバックアップを押し出さない）。同じ中身も回さない。
# 書くときは一時ファイルへ写してから rename するので、書きかけのバックアップは残らない。
backup_data_file() {
  data="$1"
  [ -s "$data" ] || return 0
  tmp="$data.bak.tmp"
  rm -f "$tmp"
  # mirakc は rename で入れ替えるので、写している間に中身が変わることはない
  cp "$data" "$tmp" 2>/dev/null || { log "バックアップを写せない: $data"; rm -f "$tmp"; return 1; }
  if ! data_file_ok "$tmp" "${2:-}" "${3:-}" "${4:-}"; then
    log "検査に通らないのでバックアップしない: $data（$DATA_PROBLEM）"
    rm -f "$tmp"
    return 1
  fi
  if [ -f "$data.bak.1" ] && cmp -s "$tmp" "$data.bak.1"; then
    rm -f "$tmp"
    return 0
  fi
  # .bak.1 が壊れていたら、.bak.2 に回さず捨てる（良い .bak.2 を壊れたもので置き換えない）
  if [ -f "$data.bak.1" ]; then
    if data_file_ok "$data.bak.1" "${2:-}" "${3:-}" "${4:-}"; then
      mv -f "$data.bak.1" "$data.bak.2"
    else
      rm -f "$data.bak.1"
    fi
  fi
  sync "$tmp" 2>/dev/null || true
  mv -f "$tmp" "$data.bak.1"
  return 0
}

# 計画のすべての局をバックアップする。$1=ring-plan.tsv
backup_data_files() {
  have_jq || return 0
  [ -f "$1" ] || return 0
  while IFS="$TAB" read -r _ts data size cs mc _; do
    backup_data_file "$data" "$cs" "$mc" "$size" || true
  done <"$1"
}

# 立て直しの結果を書く（coordinator が読み、通知して片づける）。$1=局 $2=restored|reset $3=戻した元 $4=退避した先
write_repair_result() {
  dir="${RESULT_DIR:-$STATE_DIR}"
  at="$(date +%s)"
  safe="$(printf '%s' "$1" | tr -c 'A-Za-z0-9_.-' '_')"
  name="repair-$at-$safe.result"
  n=0
  while [ -e "$dir/$name" ]; do
    n=$((n + 1))
    name="repair-$at-$safe-$n.result"
  done
  tmp="$dir/.$name.tmp"
  printf 'station=%s\nmethod=%s\nsource=%s\nat=%s\nbroken=%s\n' "$1" "$2" "$3" "$at" "$4" >"$tmp" &&
    shard_line >>"$tmp" &&
    mv -f "$tmp" "$dir/$name"
}

# チューナー別のmirakcの見張りが書く結果に付ける行（チューナー別のmirakcの名前）。チューナー別のmirakcの形でなければ何も出さない
shard_line() {
  [ -z "${SHARD_NAME:-}" ] || printf 'shard=%s\n' "$SHARD_NAME"
}

# mirakc を起こし直したこと（止めた・落ちた・起動した）を残す。coordinator が読んで、全録に関わる出来事（recording_events）として
# 記録し、片づける。録りこぼしの切れ目の原因を、あとから突き合わせるための材料（docs/design/recording-report.md §3.2）。
# $1=reason（reload：設定の反映で止めた／crash：mirakc が自分で終わった／start：コンテナの起動）
# $2=終了コード $3=動いていた秒数 $4=メッセージ。crash のときは、.data-errors の INCONSISTENT の行（なければ先頭の行）を使う。
# リングを持たない mirakc（予約・視聴の B。ring-plan が空）は、読む側がないので書かない。
# 古いものから消して、100 個までにする（coordinator が止まっている間にたまり続けないように）
write_restart_result() {
  [ -s "$STATE_DIR/current/ring-plan.tsv" ] || return 0
  at="$(date +%s)"
  message="${4:-}"
  inconsistent=0
  if [ "$1" = crash ]; then
    errors="${DATA_ERRORS:-$STATE_DIR/.data-errors}"
    if [ -s "$errors" ]; then
      if grep -q INCONSISTENT "$errors" 2>/dev/null; then
        inconsistent=1
        message="$(grep INCONSISTENT "$errors" | head -n 1)"
      else
        message="$(head -n 1 "$errors")"
      fi
    fi
  fi
  if [ "$1" = crash ] && [ "${HANG_KILLED:-0}" = 1 ]; then
    # 応答がなくて見張りが終わらせた（hang_kill）。記録の異常の行より、この理由を残す
    HANG_KILLED=0
    inconsistent=0
    message="API が ${HANG_LIMIT} 回続けて応えず、固まったと見て終わらせた"
  fi
  message="$(printf '%s' "$message" | tr '\r\n' '  ' | cut -c1-300)"
  dir="${RESULT_DIR:-$STATE_DIR}"
  # チューナー別のmirakcの見張りは同じ秒に並んで書くので、名前にチューナー別のmirakcを入れて重ならないようにする
  base="restart-$at${SHARD_NAME:+-$SHARD_NAME}"
  name="$base.result"
  n=0
  while [ -e "$dir/$name" ]; do
    n=$((n + 1))
    name="$base-$n.result"
  done
  tmp="$dir/.$name.tmp"
  printf 'reason=%s\nexit=%s\nuptime=%s\nat=%s\ninconsistent=%s\nmessage=%s\n' \
    "$1" "${2:-}" "${3:-}" "$at" "$inconsistent" "$message" >"$tmp" &&
    shard_line >>"$tmp" &&
    mv -f "$tmp" "$dir/$name"
  # shellcheck disable=SC2012
  ls -1t "$dir"/restart-*.result 2>/dev/null | tail -n +101 | while IFS= read -r old; do rm -f "$old"; done
  return 0
}

# 固まった mirakc の見張り（docs/design/recording-stability.md §2）。コンテナの healthcheck は unhealthy にするだけで、
# Docker は起こし直さない。mirakc のプロセスは生きたまま応えなくなる（I/O の詰まりなど）と、終了を見る見張りでは気づけないため、
# API（/api/version）に一定の間隔で問い合わせ、HANG_LIMIT 回続けて応えなければ終わらせる（起こし直しは既存の見張りが行う）。
# I/O が詰まっている最中に起こし直すと悪化しうるので、控えめにする：30 秒おき×6 回＝3 分応えなければ。
#   HANG_INTERVAL  問い合わせの間隔（秒、既定 30）。0 なら見張らない
#   HANG_LIMIT     続けて応えない回数（既定 6）
#   HANG_TIMEOUT   1 回の問い合わせの待ち時間（秒、既定 10）
#   HANG_GRACE     起動してからこの秒数は見ない（既定 180。番組情報と記録を読み込む間）
#   CURL           curl の実行ファイル（試験用）
HANG_INTERVAL="${HANG_INTERVAL:-30}"
HANG_LIMIT="${HANG_LIMIT:-6}"
HANG_TIMEOUT="${HANG_TIMEOUT:-10}"
HANG_GRACE="${HANG_GRACE:-180}"
HANG_FAILS=0
HANG_LAST=0
HANG_KILLED=0

# 設定ファイル（$1）の server.addrs の http のポート。なければ空
config_port() {
  sed -n 's/.*http: *["'"'"']\{0,1\}[0-9.]*:\([0-9][0-9]*\).*/\1/p' "$1" 2>/dev/null | head -n 1
}

# mirakc を起こしたとき（見張りの数え直し）
hang_reset() {
  HANG_FAILS=0
  HANG_LAST=0
}

# 動いている mirakc が固まったか。$1=ポート（空なら見ない） $2=起動してからの秒数。固まったと見たら成功
mirakc_hung() {
  [ -n "$1" ] && [ "$HANG_INTERVAL" -gt 0 ] && [ "$2" -ge "$HANG_GRACE" ] || return 1
  _now=$(date +%s)
  [ $((_now - HANG_LAST)) -ge "$HANG_INTERVAL" ] || return 1
  HANG_LAST=$_now
  if "${CURL:-curl}" -fsS --max-time "$HANG_TIMEOUT" "http://127.0.0.1:$1/api/version" >/dev/null 2>&1; then
    HANG_FAILS=0
    return 1
  fi
  HANG_FAILS=$((HANG_FAILS + 1))
  log "mirakc の API が応えない（${HANG_FAILS}/${HANG_LIMIT} 回、ポート $1）"
  [ "$HANG_FAILS" -ge "$HANG_LIMIT" ]
}

# mirakc（$1=pid）を終わらせる。止める合図のあと MIRAKC_STOP_TIMEOUT 秒（既定 10）待ち、まだ生きていれば強制する
MIRAKC_STOP_TIMEOUT="${MIRAKC_STOP_TIMEOUT:-10}"
kill_mirakc() {
  kill -TERM "$1" 2>/dev/null
  _i=0
  while kill -0 "$1" 2>/dev/null && [ "$_i" -lt $((MIRAKC_STOP_TIMEOUT * 10)) ]; do
    sleep 0.1
    _i=$((_i + 1))
  done
  if kill -0 "$1" 2>/dev/null; then
    log "mirakc が止める合図に応じないので、強制的に終わらせる（pid $1）"
    kill -KILL "$1" 2>/dev/null
  fi
  return 0
}

# 固まった mirakc（$1=pid）を終わらせる。
# 終わったあとの処理（write_restart_result の crash、起こし直し）は、mirakc が自分で終わったときと同じ道を通る
hang_kill() {
  log "mirakc が ${HANG_LIMIT} 回続けて応えない。固まったと見て終わらせる（pid $1）"
  HANG_KILLED=1
  kill_mirakc "$1"
}

# 壊れた data-file を退避して、あとの置き場を空ける。退避先を BROKEN_AS に入れる。
# 退避したものは 5 つまで残す（古いものから消す）
set_aside() {
  BROKEN_AS=""
  [ -e "$1" ] || return 0
  stamp="$(date +%Y%m%d-%H%M%S)"
  dest="$1.broken-$stamp"
  i=0
  while [ -e "$dest" ]; do
    i=$((i + 1))
    dest="$1.broken-$stamp-$i"
  done
  mv -f "$1" "$dest"
  BROKEN_AS="$dest"
  # shellcheck disable=SC2012
  ls -1t "$1".broken-* 2>/dev/null | tail -n +6 | while IFS= read -r old; do rm -f "$old"; done
}

# 1 局の記録を立て直す。$1=data-file $2=chunk-size $3=max-chunks $4=大きさ
# $5=段（1：.bak.1 から探す、2：.bak.2 から探す、3：作り直す）
# $6=1 なら、使えるバックアップがないとき作り直さずに何もしない（検査に通る記録を、戻し先なしで消さないため）
# 立て直したら 0（REPAIRED を増やす）、何もしなかったら 1
REPAIRED=0
repair_data_file() {
  data="$1"
  station="$(station_of "$data")"
  level="${5:-1}"
  for k in 1 2; do
    [ "$level" -le "$k" ] || continue
    bak="$data.bak.$k"
    [ -s "$bak" ] || continue
    if [ -f "$data" ] && cmp -s "$data" "$bak"; then
      continue
    fi
    if ! data_file_ok "$bak" "${2:-}" "${3:-}" "${4:-}"; then
      log "バックアップも使えない: $bak（$DATA_PROBLEM）"
      continue
    fi
    restore="$data.restore.tmp"
    cp "$bak" "$restore" || { rm -f "$restore"; continue; }
    sync "$restore" 2>/dev/null || true
    set_aside "$data"
    mv -f "$restore" "$data"
    log "記録をバックアップから戻した: $data ← $bak（壊れた記録は ${BROKEN_AS:-なし} に退避）"
    write_repair_result "$station" restored "${bak##*.bak.}" "$BROKEN_AS"
    REPAIRED=$((REPAIRED + 1))
    return 0
  done
  if [ "${6:-0}" = 1 ] && [ "$level" -lt 3 ]; then
    log "戻せるバックアップがないので、記録はそのままにする: $data"
    return 1
  fi
  set_aside "$data"
  : >"$data"
  log "記録を作り直した（放送画質の過去分は見られなくなる）: $data（壊れた記録は ${BROKEN_AS:-なし} に退避）"
  write_repair_result "$station" reset - "$BROKEN_AS"
  REPAIRED=$((REPAIRED + 1))
  return 0
}

# 計画の局の記録を検査し、壊れていれば立て直す。$1=ring-plan.tsv
# $2=段（既定 1）
# $3=疑わしい局（空白区切りの局の名前。空なら全局）
# $4=1 なら、検査に通る記録も段に応じてバックアップへ戻す（検査では見えない食い違いで mirakc が落ち続けるとき）。
#    戻せるバックアップがなければ、段 3 になるまでそのままにする
# 立て直した数は REPAIRED に入る
repair_data_files() {
  REPAIRED=0
  have_jq || return 0
  [ -f "$1" ] || return 0
  while IFS="$TAB" read -r _ts data size cs mc _; do
    if [ -n "${3:-}" ]; then
      case " $3 " in
        *" $(station_of "$data") "*) ;;
        *) continue ;;
      esac
    fi
    if [ "${4:-0}" != 1 ]; then
      data_file_ok "$data" "$cs" "$mc" "$size" && continue
      # 計画に合わない記録（ts-file を作り直す前の古いもの）も、壊れたものとして扱う
      log "記録が使えない: $data（$DATA_PROBLEM）"
      repair_data_file "$data" "$cs" "$mc" "$size" "${2:-1}" 0 || true
    else
      repair_data_file "$data" "$cs" "$mc" "$size" "${2:-1}" 1 || true
    fi
  done <"$1"
  return 0
}

# ---------------------------------------------------------------------------------------------
# チューナー別のmirakcの形（docs/design/timeshift-hot-change.md §4.4、§4.5）
# ---------------------------------------------------------------------------------------------

# チューナー別のmirakcの一覧（layout.tsv）の名前を 1 行ずつ出す。ファイルがなければ何も出さない
layout_names() {
  [ -f "$1" ] || return 0
  while IFS="$TAB" read -r name _rest; do
    [ -n "$name" ] && printf '%s\n' "$name"
  done <"$1"
  return 0
}

# $1 が改行区切りの一覧 $2 にあるか
in_list() {
  [ -n "$2" ] || return 1
  printf '%s\n' "$2" | grep -Fxq -- "$1"
}

# 次のチューナー別のmirakcの一覧（$1=next/）が使えるか。layout.tsv があり、チューナー別のmirakcの名前は英数字と _ - のみで重ならず、
# どのチューナー別のmirakcにも config.yml と使える ring-plan.tsv があり、同じリングを 2 つのチューナー別のmirakcが使わない
validate_layout() {
  dir="$1"
  [ -f "$dir/layout.tsv" ] || { log "チューナー別のmirakcの一覧（layout.tsv）がない"; return 1; }
  seen=""
  ok=0
  for name in $(layout_names "$dir/layout.tsv"); do
    case "$name" in
      *[!A-Za-z0-9_-]*) log "チューナー別のmirakcの名前が使えない: $name"; ok=1; continue ;;
    esac
    if in_list "$name" "$seen"; then log "チューナー別のmirakcの名前が重なる: $name"; ok=1; continue; fi
    seen="$seen
$name"
    if [ ! -f "$dir/shards/$name/config.yml" ]; then
      log "チューナー別のmirakcの設定がない: $name"
      ok=1
      continue
    fi
    validate_ring_plan "$dir/shards/$name/ring-plan.tsv" || ok=1
  done
  [ "$ok" = 0 ] || return 1
  # 同じリングを 2 つのチューナー別のmirakcが使うと、2 つの mirakc が 1 つのファイルに書いて壊れる
  dup="$(union_plans "$dir/shards" "$(layout_names "$dir/layout.tsv")" | cut -f1 | sort | uniq -d | head -n 1)"
  [ -z "$dup" ] || { log "同じリングを 2 つのチューナー別のmirakcが使う: $dup"; return 1; }
  return 0
}

# チューナー別のmirakcの計画を合わせて出す。$1=チューナー別のmirakcの親（shards/ か next/shards/） $2=チューナー別のmirakcの名前の一覧 $3=親の下の置き場（既定 なし）
union_plans() {
  for name in $2; do
    plan="$1/$name${3:+/$3}/ring-plan.tsv"
    [ -f "$plan" ] && cat "$plan"
  done
  return 0
}

# チューナー別のmirakcの設定が同じか。$1、$2=config.yml と ring-plan.tsv のあるディレクトリ
same_shard() {
  [ -f "$2/config.yml" ] || return 1
  cmp -s "$1/config.yml" "$2/config.yml" && cmp -s "$1/ring-plan.tsv" "$2/ring-plan.tsv"
}

# このイメージで使える受信の道具の印（状態ディレクトリの image-features。1行に1つ）を、起動のたびに書き直す。
# 更新の守り（docs/design/isdb-scanner.md §6）：設定を作って反映する側（worker、coordinator）が、この印にない道具を使う設定を
# 古いイメージのコンテナへ反映しないために読む。印がない（古いイメージ）なら、使えないものとみなされる。
#   MIRUNE_TUNE_BIN  mirune-tune の実行ファイル（既定 mirune-tune）　RECISDB  recisdb の実行ファイル（既定 recisdb）
write_image_features() {
  file="$STATE_DIR/image-features"
  {
    if command -v "${MIRUNE_TUNE_BIN:-mirune-tune}" >/dev/null 2>&1 && command -v "${RECISDB:-recisdb}" >/dev/null 2>&1; then
      echo mirune-tune
    fi
  } >"$file.tmp" && mv -f "$file.tmp" "$file"
}
