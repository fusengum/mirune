#!/bin/sh
# mirakc A の監督プロセス（docs/design/skeleton.md §6.4）。Mirune のコンテナから docker は操作しない。
# 設定の反映は、状態ディレクトリの next/ に設定を置いて reload ファイルを置くことで行う。
#
# 2 つの形を扱う（docs/design/timeshift-hot-change.md §4.4、§4.5）：
#   1 プロセスの形：next/config.yml。mirakc を 1 つ動かす（予約・視聴の B と、チューナー別のmirakcの形より前の全録）
#   チューナー別のmirakcの形：next/layout.tsv と next/shards/<名前>/。全録用のチューナーごとに mirakc を 1 つ動かし、反映では
#            中身が変わったチューナー別のmirakcだけを起こし直す（shards.sh）。1 プロセスの形で next/layout.tsv の反映を受けると、
#            チューナー別のmirakcの形に移る。チューナー別のmirakcの形で next/config.yml の反映を受けると、1 プロセスの形に戻る
#
# 環境変数（テスト用の上書きを含む）：
#   STATE_DIR       状態ディレクトリ（既定 /var/lib/mirakc）
#   MIRAKC_BIN      mirakc の実行ファイル
#   PCSCD           0 なら pcscd を起こさない
#   PCSCD_RUN_DIR   pcscd のソケットと pid ファイルを置くディレクトリ（既定 /run/pcscd）
#   PCSCD_PROC_DIR  プロセスの一覧（既定 /proc）。pcscd の pid ファイルがないときに探す
#   CARD_PROBE_INTERVAL  新しい復号器がカードを使えるかを確かめる間隔（秒、既定 120）
#   CARD_PROBE_TIMEOUT   その確かめの待ち時間（秒、既定 10）。過ぎたら、カードを使えないとみなす
#   CARD_PROBE_COOLDOWN  その確かめで pcscd を起動し直す最短の間隔（秒、既定 1800）
#   POLL_INTERVAL   reload を見る間隔（秒）
#   ROLLBACK_WINDOW 入れ替えた直後に落ちたら戻すと見なす秒数
#   RESTART_DELAY   mirakc が落ちたときの再起動までの秒数
#   BACKUP_INTERVAL 記録（data-file）のバックアップを取る間隔（秒、既定 600）
#   BACKUP_AFTER    起動してからバックアップを取り始めるまでの秒数（既定は CRASH_WINDOW と同じ）
#   CRASH_WINDOW    起動してからこの秒数より短く終わったら「すぐ落ちた」と数える（既定 60）
#   CRASH_LIMIT     続けて「すぐ落ちた」がこの回数になったら、記録をバックアップへ戻す（既定 3）
#   MIRAKC_STOP_TIMEOUT  mirakc に止める合図を送ってから、強制的に終わらせるまでの秒数（既定 10）
#   HANG_INTERVAL / HANG_LIMIT / HANG_TIMEOUT / HANG_GRACE  固まった mirakc の見張り（lib.sh の mirakc_hung。既定は 30 秒おき×6 回、10 秒、起動後 180 秒は見ない）
#   SHARD_STOP_TIMEOUT  チューナー別のmirakcを止めるとき、見張りの処理が終わるのを待つ秒数（既定 30）
#   CARD_READER_SH  カードリーダーの確認の関数（既定 lib.sh と同じ場所の card-reader.sh）
#   CONTRACT_CHECK_SH  有料の局をカードで確かめる関数（既定 lib.sh と同じ場所の contract-check.sh）
#   REDECODE_SH     暗号のまま録られた録画を解き直す関数（既定 lib.sh と同じ場所の redecode.sh）
#   SHARDS_SH       チューナー別のmirakcの形の関数（既定 lib.sh と同じ場所の shards.sh）
#   ISDB_SCAN_SH    チューナーの一覧とチャンネルのスキャン（既定 lib.sh と同じ場所の scan.sh。docs/design/isdb-scanner.md §2）
#   MIRUNE_STORAGE_MARKERS  目印を確かめる置き場所の種類（ring,archive,backup。空なら確かめない。docs/design/installer.md §17）
#   MIRUNE_INSTALL_ID       インストールの印（目印の install_id と合わせる）
#   STORAGE_ROOT            置き場所の親（既定 /srv/mirune）
#   STORAGE_LOG_INTERVAL    目印を待つ間に、ログを出す間隔（秒、既定 60）

set -u

STATE_DIR="${STATE_DIR:-/var/lib/mirakc}"
MIRAKC_BIN="${MIRAKC_BIN:-/usr/local/bin/mirakc}"
PCSCD="${PCSCD:-1}"
PCSCD_RUN_DIR="${PCSCD_RUN_DIR:-/run/pcscd}"
PCSCD_PROC_DIR="${PCSCD_PROC_DIR:-/proc}"
POLL_INTERVAL="${POLL_INTERVAL:-1}"
ROLLBACK_WINDOW="${ROLLBACK_WINDOW:-60}"
RESTART_DELAY="${RESTART_DELAY:-5}"
CRASH_WINDOW="${CRASH_WINDOW:-60}"
CRASH_LIMIT="${CRASH_LIMIT:-3}"
BACKUP_INTERVAL="${BACKUP_INTERVAL:-600}"
BACKUP_AFTER="${BACKUP_AFTER:-$CRASH_WINDOW}"
SHARD_STOP_TIMEOUT="${SHARD_STOP_TIMEOUT:-30}"

LIB_SH="${LIB_SH:-/usr/local/lib/mirune/lib.sh}"
# shellcheck source=lib.sh
. "$LIB_SH"
# shellcheck source=card-reader.sh
. "${CARD_READER_SH:-$(dirname "$LIB_SH")/card-reader.sh}"
# shellcheck source=contract-check.sh
. "${CONTRACT_CHECK_SH:-$(dirname "$LIB_SH")/contract-check.sh}"
# shellcheck source=redecode.sh
. "${REDECODE_SH:-$(dirname "$LIB_SH")/redecode.sh}"
# shellcheck source=shards.sh
. "${SHARDS_SH:-$(dirname "$LIB_SH")/shards.sh}"
# shellcheck source=scan.sh
. "${ISDB_SCAN_SH:-$(dirname "$LIB_SH")/scan.sh}"

# 状態ディレクトリは絶対パスに限る（チューナー別のmirakcの形の片づけが、この下のディレクトリを消すため）
case "$STATE_DIR" in
  /?*) ;;
  *) log "STATE_DIR が絶対パスでない: $STATE_DIR"; exit 1 ;;
esac

# 設定の epg.cache-dir は存在するディレクトリでなければ mirakc が起動しない
mkdir -p "$STATE_DIR" "$STATE_DIR/epg"
# このイメージで使える受信の道具の印（古いイメージのコンテナに、新しい受信の設定を反映させないため）
write_image_features
SHARDS_DIR="$STATE_DIR/shards"
RUN_DIR="$STATE_DIR/.run"
# チューナー別のmirakcの見張りも、結果のファイル（restart-*.result、repair-*.result）は根に置く（coordinator が読む場所）
RESULT_DIR="$STATE_DIR"
SHARD_NAME=""
# 前のコンテナのチューナー別のmirakcの見張りの pid は使えない
rm -rf "${RUN_DIR:?}"
# 前のコンテナの解き直しとスキャンはもう動いていない（印が残ると、次の要求を受けない）
rm -f "$STATE_DIR/.redecode.running" "$STATE_DIR/.isdb-scan.running"
# どちらの形で動かすか（shards：チューナー別のmirakcの形）。チューナー別のmirakcの形への移行の途中なら MIGRATE=1
mode=single
MIGRATE=0
NEXT_MODE=""
pid=""
logpid=""
stopping=0
fresh=0
# コンテナを起動して最初の mirakc の起動か（start として残す）
first_start=1
# 続けて「すぐ落ちた」回数と、そのたびに進める立て直しの段（落ち着いたら戻す）
crashes=0
repair_round=0
# mirakc のログのうち、記録の異常に見えるもの。続けて落ちたときに、記録のせいかを見立てる
DATA_ERRORS="$STATE_DIR/.data-errors"
LOG_FIFO="$STATE_DIR/.mirakc-log.fifo"

# shellcheck disable=SC2329 # trap（TERM、INT）から呼ばれる
on_term() {
  stopping=1
  [ -n "$pid" ] && kill -TERM "$pid" 2>/dev/null
  signal_shards
}
trap on_term TERM INT

# ボリュームに残る mirune-reader（使用しないカードリーダーの選択）を消す。復号器は pcscd に見えている最初のリーダーを使う
# （docs/design/tuner-pc-decode.md §5.1、§7の3）
remove_reader_selection() {
  rm -f "$PCSCD_RUN_DIR/mirune-reader" "$PCSCD_RUN_DIR/mirune-reader.tmp"
}

start_pcscd() {
  [ "$PCSCD" = 1 ] || return 0
  # B-CAS カードは、このコンテナの中の pcscd が持つ。ホストの pcscd とはプロトコルの版が合わない
  # ソケットの置き場はボリューム（compose の pcscd-run）なので、前のコンテナの pid とソケットが残っている。
  # 残った pid ファイルがあると pcscd が起動を断ることがあるので、起こす前に消す
  rm -f "$PCSCD_RUN_DIR/pcscd.comm" "$PCSCD_RUN_DIR/pcscd.pid"
  remove_reader_selection
  pcscd --disable-polkit
  i=0
  while [ ! -S "$PCSCD_RUN_DIR/pcscd.comm" ] && [ "$i" -lt 50 ]; do
    sleep 0.2
    i=$((i + 1))
  done
  [ -S "$PCSCD_RUN_DIR/pcscd.comm" ] || log "pcscd のソケットができない（復号できない）"
}

# 動いている pcscd の pid（なければ空）。pid ファイルを読み、なければ /proc から探す
pcscd_pid() {
  p="$(cat "$PCSCD_RUN_DIR/pcscd.pid" 2>/dev/null || true)"
  case "$p" in
    '' | *[!0-9]*) p="" ;;
  esac
  if [ -z "$p" ]; then
    for c in "$PCSCD_PROC_DIR"/[0-9]*/comm; do
      [ -r "$c" ] || continue
      [ "$(cat "$c" 2>/dev/null)" = pcscd ] || continue
      p="${c#"$PCSCD_PROC_DIR"/}"
      p="${p%/comm}"
      break
    done
  fi
  printf '%s' "$p"
}

# プロセスが生きているか。終わったが回収されていない（ゾンビ）ものは、生きているとみなさない。
# pcscd は自分で子プロセスに分かれて動くので、このスクリプトが親として回収しない
process_alive() {
  kill -0 "$1" 2>/dev/null || return 1
  case "$(cat "$PCSCD_PROC_DIR/$1/stat" 2>/dev/null)" in
    *") Z "*) return 1 ;;
  esac
  return 0
}

# pcscd を止めて起動し直す。コンテナの中の pcscd は udev がなく、起動したあとに挿した（usbipd で渡した、挿し直した）
# カードリーダーを拾わない。起動し直せば、いま見えているリーダーを読み直す。
# mirakc は止めない。動いている復号器は止める（stop_decoders）
restart_pcscd() {
  [ "$PCSCD" = 1 ] || return 0
  log "pcscd を起動し直す（後から挿したカードリーダーを読み直す）"
  old="$(pcscd_pid)"
  if [ -n "$old" ] && process_alive "$old"; then
    kill -TERM "$old" 2>/dev/null
    i=0
    while process_alive "$old" && [ "$i" -lt 50 ]; do
      sleep 0.1
      i=$((i + 1))
    done
    if process_alive "$old"; then kill -KILL "$old" 2>/dev/null; fi
  fi
  # 残ったソケットを、起動の待ちの対象に見誤らないよう、先に消す
  rm -f "$PCSCD_RUN_DIR/pcscd.comm" "$PCSCD_RUN_DIR/pcscd.pid"
  start_pcscd
  stop_decoders
}

# 動いている復号器（arib-b25-stream-test。comm は15文字で切れる）を止める。pcscd を起動し直すと、復号器は前の
# pcscd とのつながりを失ったまま、つなぎ直さずに暗号を残して流し続ける。全録の受信は番組ごとに切れず何時間も
# 続くので、そのままでは暗号のまま録り続ける。止めると mirakc が
# 受信を始め直し、新しい pcscd につながる（約20秒途切れる）
stop_decoders() {
  n=0
  for c in "$PCSCD_PROC_DIR"/[0-9]*/comm; do
    [ -r "$c" ] || continue
    [ "$(cat "$c" 2>/dev/null)" = arib-b25-stream ] || continue
    p="${c#"$PCSCD_PROC_DIR"/}"
    p="${p%/comm}"
    if kill -TERM "$p" 2>/dev/null; then n=$((n + 1)); fi
  done
  [ "$n" -eq 0 ] || log "復号器を${n}本止めた（新しい pcscd につなぎ直すため。受信は mirakc が始め直す）"
}

# 新しい復号器がカードを使えるかの見張り。pcscd を起動し直したあと、LAN越しのカードで、新しく始めた復号器が
# カードの初期化に失敗し続け、動いていた復号器も暗号を多く残す状態が2時間あまり続いた
# （予約・視聴の番組情報のジョブが有料の局を調べられず、予約を録れなかった）。
# pcscd をもう一度起動し直すと直った。番組が終わって変換するまで気づけないので、ここで2分ごとに確かめ、
# 2回続けて初期化に失敗したら起動し直す（同じ原因で起こし直し続けないよう、30分に1回まで）。
# カードを使っているとき（このコンテナに復号器がいる、LAN越しのカードを選んでいる）のみ確かめる
CARD_PROBE_INTERVAL="${CARD_PROBE_INTERVAL:-120}"
CARD_PROBE_TIMEOUT="${CARD_PROBE_TIMEOUT:-10}"
CARD_PROBE_COOLDOWN="${CARD_PROBE_COOLDOWN:-1800}"
CARD_PROBE_LAST=$(date +%s)
CARD_PROBE_FAILS=0
CARD_PROBE_RESTARTED=0

decoders_running() {
  for c in "$PCSCD_PROC_DIR"/[0-9]*/comm; do
    [ -r "$c" ] || continue
    [ "$(cat "$c" 2>/dev/null)" != arib-b25-stream ] || return 0
  done
  return 1
}

# 復号器を入力なしで動かし、初期化の失敗の行が出るか、CARD_PROBE_TIMEOUT 秒で終わらない（pcscd が固まっている）なら 1。
# 出力そのものは捨てる（カードの番号などを残さない）
card_init_ok() {
  command -v "$B25_STREAM_TEST" >/dev/null 2>&1 || return 0
  err="$(timeout -k 5 "$CARD_PROBE_TIMEOUT" "$B25_STREAM_TEST" -v 0 </dev/null 2>&1 >/dev/null)"
  # 124 は時間切れ、137 はそのあとの強制終了
  case $? in
    124 | 137) return 1 ;;
  esac
  case "$err" in
    *B_CAS_CARD::init*) return 1 ;;
  esac
  return 0
}

probe_card() {
  [ "$PCSCD" = 1 ] || return 0
  now=$(date +%s)
  [ $((now - CARD_PROBE_LAST)) -ge "$CARD_PROBE_INTERVAL" ] || return 0
  CARD_PROBE_LAST=$now
  if ! decoders_running || card_init_ok; then
    CARD_PROBE_FAILS=0
    return 0
  fi
  CARD_PROBE_FAILS=$((CARD_PROBE_FAILS + 1))
  [ "$CARD_PROBE_FAILS" -ge 2 ] || return 0
  [ $((now - CARD_PROBE_RESTARTED)) -ge "$CARD_PROBE_COOLDOWN" ] || return 0
  log "新しい復号器がカードを初期化できない（2回続けて）。pcscd を起動し直す"
  CARD_PROBE_RESTARTED=$now
  CARD_PROBE_FAILS=0
  restart_pcscd
}

# pcscd を借りる側（PCSCD=0、予約・視聴の B）。A が pcscd を起動し直したら（pid が変わったら）、こちらの
# 復号器も前の pcscd をつかんだままになるので止める（予約録画が番組の終わりまで暗号のまま録られないように）
follow_shared_pcscd() {
  cur="$(cat "$PCSCD_RUN_DIR/pcscd.pid" 2>/dev/null || true)"
  case "$cur" in
    '' | *[!0-9]*) return 0 ;;
  esac
  if [ -n "${SHARED_PCSCD_PID:-}" ] && [ "$cur" != "$SHARED_PCSCD_PID" ]; then stop_decoders; fi
  SHARED_PCSCD_PID=$cur
}

# coordinator が置く「pcscd を起動し直す」要求（状態ディレクトリの restart-pcscd）を受ける。
# 受けたらファイルを消してから起動し直す（続けて置かれても、1 回ずつ処理する）
handle_pcscd_request() {
  # 初期設定の「カードリーダーの確認」の要求もここで受ける（card-reader.sh。mirakc が動いている間も、チューナー別のmirakcの形でも通る）
  handle_card_reader_request
  # 有料の局をカードで確かめる要求（contract-check.sh。docs/design/paid-channels-remote-card.md §2.2）
  [ "$PCSCD" != 1 ] || handle_contract_request
  # 暗号のまま録られた録画の解き直しの要求（redecode.sh。docs/design/paid-channels-remote-card.md §6）
  [ "$PCSCD" != 1 ] || handle_redecode_request
  # このマシンのチューナーの一覧とチャンネルのスキャンの要求（scan.sh。coordinatorは全録のmirakc Aにだけ置く）
  handle_isdb_scan_request
  [ "$PCSCD" = 1 ] || follow_shared_pcscd
  probe_card
  [ -f "$STATE_DIR/restart-pcscd" ] || return 0
  rm -f "$STATE_DIR/restart-pcscd"
  restart_pcscd
}

# mirakc のログをそのまま流しつつ、記録の異常に見える行だけを DATA_ERRORS に残す
filter_log() {
  n=0
  while IFS= read -r line; do
    printf '%s\n' "$line" >&2
    case "$line" in
      *INCONSISTENT*|*"Failed to load records"*|*"Recover or simply remove"*|*"config inconsistent"*|*"Not matched"*)
        if [ "$n" -lt 50 ]; then
          printf '%s\n' "$line" >>"$DATA_ERRORS"
          n=$((n + 1))
        fi
        ;;
    esac
  done
}

start_mirakc() {
  : >"$DATA_ERRORS"
  rm -f "$LOG_FIFO"
  logpid=""
  if mkfifo "$LOG_FIFO" 2>/dev/null; then
    filter_log <"$LOG_FIFO" &
    logpid=$!
    MIRAKC_CONFIG="$STATE_DIR/current/config.yml" "$MIRAKC_BIN" >"$LOG_FIFO" 2>&1 &
  else
    log "ログの経路を作れない。記録の異常を見立てられない"
    MIRAKC_CONFIG="$STATE_DIR/current/config.yml" "$MIRAKC_BIN" &
  fi
  pid=$!
  # チューナー別のmirakcの見張りが先に消えたとき、残った mirakc を根が終わらせるために残す（shards.sh の kill_orphan_mirakc）
  printf '%s\n' "$pid" >"$STATE_DIR/.mirakc.pid"
}

# mirakc が終わったあと、ログの残りが流れ切るのを少しだけ待つ（子のプロセスが出力を握り続けても、待ちすぎない）
finish_log() {
  if [ -n "$logpid" ]; then
    i=0
    while kill -0 "$logpid" 2>/dev/null && [ "$i" -lt 30 ]; do
      sleep 0.1
      i=$((i + 1))
    done
    kill "$logpid" 2>/dev/null
    wait "$logpid" 2>/dev/null
    logpid=""
  fi
  rm -f "$LOG_FIFO" "$STATE_DIR/.mirakc.pid"
}

stop_mirakc() {
  STOP_STATUS=0
  if [ -n "$pid" ]; then
    kill_mirakc "$pid"
    wait "$pid" 2>/dev/null
    STOP_STATUS=$?
    pid=""
    finish_log
  fi
}

# 続けて落ちたとき、原因が記録（data-file）らしければ、バックアップへ戻す。
# 段を 1 → 2 → 3 と進め、3 回やっても落ちるなら、それ以上は戻さない（無限に繰り返さない）。
# 記録の異常がログに見えないとき（チューナーの異常など）は、記録に触らない
recover_from_crash_loop() {
  plan="$STATE_DIR/current/ring-plan.tsv"
  [ -f "$plan" ] || return 0
  if [ ! -s "$DATA_ERRORS" ]; then
    log "続けて落ちたが、記録の異常は見当たらない。バックアップへは戻さない"
    return 0
  fi
  if [ "$repair_round" -ge 3 ]; then
    log "記録の立て直しを尽くした。これ以上は戻さない（原因は記録ではないかもしれない）"
    return 0
  fi
  repair_round=$((repair_round + 1))
  suspects="$(grep -o 'recorder\.name="[^"]*"' "$DATA_ERRORS" | sed 's/^recorder\.name="ch_//; s/"$//' | sort -u | tr '\n' ' ')"
  log "続けて落ちた。記録の異常がログにある。立て直す（段 $repair_round、対象：${suspects:-全局}）"
  # まず、読めない記録を直す。なければ、検査に通る記録も段に応じて戻す
  repair_data_files "$plan" 1 "$suspects" 0
  if [ "$REPAIRED" = 0 ]; then
    repair_data_files "$plan" "$repair_round" "$suspects" 1
  fi
}

start_pcscd

# 録画用のディスクの目印を待つ（docs/design/installer.md §17.3）。ディスクがマウントされていない置き場所に、
# ルートのディスクの上で録画を始めない。pcscd は先に起こしてある（待つ間も予約・視聴が復号に使えるように）。
# ここで待っても、起動したあとにホストがマウントしたディスクはコンテナから見えないので、戻ったときはホストの見張り
# （deploy/storage/watch.sh）がこのコンテナを起動し直す
waiting=$(missing_storage_markers)
if [ -n "$waiting" ]; then
  log "録画用のディスクの目印がない（$waiting）。ディスクがマウントされるまで mirakc を起動せずに待つ"
  last_log=$(date +%s)
  while [ "$stopping" = 0 ]; do
    waiting=$(missing_storage_markers)
    [ -n "$waiting" ] || break
    handle_pcscd_request
    now=$(date +%s)
    if [ $((now - last_log)) -ge "${STORAGE_LOG_INTERVAL:-60}" ]; then
      log "まだ録画用のディスクの目印がない（$waiting）。待っている"
      last_log=$now
    fi
    sleep "$POLL_INTERVAL"
  done
  [ "$stopping" = 0 ] || exit 0
  log "録画用のディスクの目印が見つかった。mirakc を起動する"
fi

if [ -f "$STATE_DIR/migrate-to-shards" ]; then
  # 更新のコマンドの移行（管理コマンド mirakc migrate --step prepare）：作り直す前に、チューナー別のmirakcの形の設定（next/layout.tsv）と
  # この印を置いてある。古いentrypointは使わず、作り直したこのentrypointが起動のときにチューナー別のmirakcの形に移る。
  # 作り直しの1回の途切れで済ませる（1プロセスの形で起こしてから移すと、もう1回途切れる）
  rm -f "$STATE_DIR/migrate-to-shards"
  if [ -f "$STATE_DIR/next/layout.tsv" ] && [ -f "$STATE_DIR/current/config.yml" ] && [ ! -f "$STATE_DIR/layout.tsv" ]; then
    log "移行の印を受けた。起動のときにチューナー別のmirakcの形に移る"
    mode=shards
    MIGRATE=1
  elif [ -f "$STATE_DIR/layout.tsv" ]; then
    log "移行の印があったが、すでにチューナー別のmirakcの形で動いている"
    mode=shards
  else
    log "移行の印があったが、チューナー別のmirakcの形の設定（next/layout.tsv）か今の設定がない。移さない"
  fi
fi
if [ "$mode" = shards ]; then
  :
elif [ -f "$STATE_DIR/layout.tsv" ]; then
  mode=shards
elif [ ! -f "$STATE_DIR/current/config.yml" ] && [ -f "$STATE_DIR/next/layout.tsv" ]; then
  # 起動時に next/ だけがあれば、それを使う（チューナー別のmirakcの形。run_shards が反映する）
  mode=shards
elif [ ! -f "$STATE_DIR/current/config.yml" ] && [ -f "$STATE_DIR/next/config.yml" ]; then
  # 起動時に next/ だけがあれば、それを使う
  promote_next && fresh=1
fi
rm -f "$STATE_DIR/reload"

while [ "$stopping" = 0 ]; do
  if [ "$mode" = shards ]; then
    run_shards
    [ -n "$NEXT_MODE" ] || break
    mode="$NEXT_MODE"
    continue
  fi

  if [ ! -f "$STATE_DIR/current/config.yml" ]; then
    log "設定を待っている（$STATE_DIR/next に置いて reload を作る）"
    while [ "$stopping" = 0 ] && [ ! -f "$STATE_DIR/reload" ]; do
      handle_pcscd_request
      sleep "$POLL_INTERVAL"
    done
    [ "$stopping" = 0 ] || break
    rm -f "$STATE_DIR/reload"
    if [ -f "$STATE_DIR/next/layout.tsv" ]; then
      # チューナー別のmirakcの形の設定（run_shards が反映する）
      mode=shards
      continue
    fi
    promote_next && fresh=1
    continue
  fi

  # ring-plan に合わせて、起動のたびにリングを確かめる
  plan="$STATE_DIR/current/ring-plan.tsv"
  if [ -f "$plan" ]; then
    if ! ring_storage_ready; then
      handle_pcscd_request
      sleep "$POLL_INTERVAL"
      continue
    fi
    prepare_ring "$plan" || log "リングを用意できない"
    # 壊れた記録のまま起動すると、全局の録画が止まる。読めなければバックアップへ戻し、戻せなければ作り直す
    repair_data_files "$plan" 1 "" 0
  fi

  start_mirakc
  started=$(date +%s)
  last_backup=0
  log "mirakc を起動した pid=$pid"
  hang_reset
  api_port="$(config_port "$STATE_DIR/current/config.yml")"
  [ "$fresh" = 1 ] && write_result started "反映した設定で mirakc を起動した"
  if [ "$first_start" = 1 ]; then
    first_start=0
    write_restart_result start "" "" "コンテナの起動"
  fi

  while [ "$stopping" = 0 ] && kill -0 "$pid" 2>/dev/null; do
    if [ -f "$STATE_DIR/reload" ]; then
      rm -f "$STATE_DIR/reload"
      log "reload を受けた。mirakc を止める"
      stop_mirakc
      write_restart_result reload "$STOP_STATUS" "$(($(date +%s) - started))" "設定の反映"
      if [ -f "$STATE_DIR/next/layout.tsv" ]; then
        # チューナー別のmirakcの形へ移る。1 プロセスの設定は previous/ に残し、チューナー別のmirakcがすぐ落ちたときの戻し先にする
        mode=shards
        MIGRATE=1
        break
      fi
      promote_next && fresh=1 || fresh=0
      break
    fi
    handle_pcscd_request
    now=$(date +%s)
    uptime=$((now - started))
    # 落ち着いて動いたら、続けて落ちた数と立て直しの段を戻す
    if [ "$uptime" -ge "$CRASH_WINDOW" ]; then
      crashes=0
      repair_round=0
    fi
    # 動き続けている間に、検査に通った記録をバックアップする
    if [ "$uptime" -ge "$BACKUP_AFTER" ] && [ $((now - last_backup)) -ge "$BACKUP_INTERVAL" ]; then
      last_backup=$now
      backup_data_files "$plan"
    fi
    # API が応えなくなった mirakc は終わらせる（終わったあとは、自分で終わったときと同じ道で起こし直す）
    if mirakc_hung "$api_port" "$uptime"; then hang_kill "$pid"; fi
    sleep "$POLL_INTERVAL"
  done

  [ "$stopping" = 0 ] || break
  if [ -n "$pid" ]; then
    # reload ではなく、mirakc が自分で終わった
    wait "$pid" 2>/dev/null
    status=$?
    pid=""
    finish_log
    runtime=$(($(date +%s) - started))
    log "mirakc が終了した status=$status（動いた時間 $runtime 秒）"
    write_restart_result crash "$status" "$runtime" ""
    rolled=0
    if [ "$fresh" = 1 ] && [ "$runtime" -lt "$ROLLBACK_WINDOW" ]; then
      if rollback_to_previous; then
        rolled=1
        crashes=0
      else
        log "戻し先がないので、そのまま再起動する"
      fi
    fi
    fresh=0
    if [ "$rolled" = 0 ]; then
      if [ "$runtime" -lt "$CRASH_WINDOW" ]; then
        crashes=$((crashes + 1))
      else
        crashes=0
        repair_round=0
      fi
      if [ "$crashes" -ge "$CRASH_LIMIT" ]; then
        crashes=0
        recover_from_crash_loop
      fi
      sleep "$RESTART_DELAY"
    fi
  fi
done

stop_mirakc
stop_all_shards
log "停止した"
exit 0
