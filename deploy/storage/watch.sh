#!/bin/sh
# 録画用のディスクの見張り（docs/design/installer.md §17.4）。POSIX sh。
# 動かし方は2つ：
#   - composeのguardコンテナが、60秒のループで動かす（MIRUNE_HOST_ROOT=/host。ホストの / を読み取りで渡してある）
#   - systemdのタイマー（mirune-storage-watch.timer）が1分ごとに、Miruneの動作ユーザー（dockerグループ）で動かす
#   1. deploy/.env の MIRUNE_STORAGE_MARKERS の置き場所（ホストのパス）の目印（.mirune-storage）を確かめる。鍵がなければ何もしない
#   2. 見つからなければ、始まりの時刻を残す。
#      - workerのコンテナが動いていなければ、3分続いたら1回、続く間は6時間ごとに、DiscordのWebhookへ「録画用のディスクが見つかりません」を送る
#      - workerが動いていれば、coordinatorが知らせる。ただし、動いている最中にディスクが外れると、コンテナは古いマウントを
#        握り続けて目印が見え、coordinatorは気づけない。coordinatorの通知が出ていない（その始まりのあとに
#        storage_missingの通知がない）まま少し待ったら、この見張りが自分で知らせる
#   3. すべて戻ったら、Miruneのコンテナのうち、置き場所が見えていないものだけを起こし直し、この見張りが知らせていたなら
#      「録画用のディスクが戻りました。全録を再開しました」を送る。起動に失敗して止まっているものは起こすが、
#      利用者が止めたものは起こさない。目印が中から見えている、正常に起動したコンテナは触らない
#   4. 録画用のディスクとは別に、起動に失敗して止まった全録（mirakc-a、mirakc-b）とworker・webを、間を空けて起こし直す
#      （docs/design/recording-stability.md §4。起動のときにチューナーのデバイスがなく、コンテナが起動に失敗したとき）。
#      鍵がなくても行う
# dockerを使えない・一時的に失敗したときは、workerが動いているかを読めないので、状態を変えず次の回に回す。
# Webhookは、Miruneのデータベースの設定（notify.discord_webhook_url）を、postgresのコンテナのpsqlで読む。
# 値は画面にもログにも出さない（curlには、設定を標準入力で渡し、コマンドの引数に出さない）。
# 試験のために差し替えられる環境変数：
#   MIRUNE_DEPLOY_DIR   deploy/ のディレクトリ（既定はこのスクリプトの親）
#   MIRUNE_HOST_ROOT    ホストの / が見えている場所（guardでは/host）。ホストのパス（置き場所、/proc、systemdの部品）に前置きする。
#                       空なら前置きなし。ホストにsystemdの見張りの部品がある間は、二重に動かないよう何もしない
#   WATCH_STATE_DIR     状態のディレクトリ（既定 <MIRUNE_DATA_DIR>/storage-watch）
#   WATCH_NOTIFY_AFTER  見つからない状態がこの秒数続いたら知らせる（既定180）
#   WATCH_COORD_GRACE   workerが動いているとき、coordinatorの通知を待つ秒数（既定240。しきい値の3分と1分ごとの確認のあと）
#   WATCH_STALE_AFTER   ディスクが外れる前から動いているコンテナを「古いマウントを握っている」と見るまでの秒数（既定120）
#   WATCH_REPEAT        続く間に、もう一度知らせるまでの秒数（既定21600）
#   WATCH_NOW           今の時刻（UNIXの秒）
#   WATCH_REVIVE_MAX    起動に失敗して止まった全録を起こし直す回数の上限（既定8）
#   WATCH_REVIVE_BASE   起こし直す間隔の最初の秒数（既定60。回ごとに倍にする）
#   WATCH_REVIVE_CAP    起こし直す間隔の上限の秒数（既定1800）
#   WATCH_UPDATE_RUNNING 更新の最中の印のファイル（既定 <deploy>/.update-state/running）

set -eu
umask 077

DEPLOY_DIR=${MIRUNE_DEPLOY_DIR:-$(cd "$(dirname "$0")/.." && pwd)}
ENV_FILE=$DEPLOY_DIR/.env
MARKER=.mirune-storage
NOTIFY_AFTER=${WATCH_NOTIFY_AFTER:-180}
COORD_GRACE=${WATCH_COORD_GRACE:-240}
STALE_AFTER=${WATCH_STALE_AFTER:-120}
REPEAT=${WATCH_REPEAT:-21600}
NOW=${WATCH_NOW:-$(date +%s)}
HOST_ROOT=${MIRUNE_HOST_ROOT:-}

log() { printf '%s\n' "$*"; }

# $1=鍵。.env の値（引用符を外す）
env_get() {
  [ -f "$ENV_FILE" ] || return 0
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}

MARKERS=$(env_get MIRUNE_STORAGE_MARKERS)
INSTALL_ID=$(env_get MIRUNE_INSTALL_ID)
DATA_DIR=$(env_get MIRUNE_DATA_DIR)
DATA_DIR=${DATA_DIR:-/var/lib/mirune}
STATE_DIR=${WATCH_STATE_DIR:-$DATA_DIR/storage-watch}

# ホストのsystemdの見張りが残っている間は、通知と再起動が二重にならないよう何もしない
if [ -n "$HOST_ROOT" ] && [ -e "$HOST_ROOT/etc/systemd/system/mirune-storage-watch.timer" ]; then
  if [ ! -f "$STATE_DIR/legacy-noted" ]; then
    mkdir -p "$STATE_DIR"
    : >"$STATE_DIR/legacy-noted"
    log 'ホストにsystemdの見張り（mirune-storage-watch.timer）があるため、何もしない'
  fi
  exit 0
fi

# $1=種類。ホストの置き場所（composeの既定と同じ）
storage_path() {
  case "$1" in
    ring) _v=$(env_get MIRUNE_RING_ROOT); printf '%s' "${_v:-$DATA_DIR/ring}" ;;
    archive) _v=$(env_get MIRUNE_ARCHIVE_ROOT); printf '%s' "${_v:-$DATA_DIR/archive}" ;;
    backup) env_get MIRUNE_BACKUP_ROOT ;;
  esac
}

storage_label() {
  case "$1" in
    ring) printf '全録の録画先' ;;
    archive) printf '変換済みの番組の保存先' ;;
    backup) printf 'バックアップの保存先' ;;
  esac
}

# $1=目印のファイル。有効なら成功（インストールの印があれば一致も見る）
marker_valid() {
  [ -f "$HOST_ROOT$1" ] || return 1
  [ -z "$INSTALL_ID" ] || grep -qx "install_id=$INSTALL_ID" "$HOST_ROOT$1" 2>/dev/null
}

REVIVE_MAX=${WATCH_REVIVE_MAX:-8}
REVIVE_BASE=${WATCH_REVIVE_BASE:-60}
REVIVE_CAP=${WATCH_REVIVE_CAP:-1800}
UPDATE_RUNNING=${WATCH_UPDATE_RUNNING:-$DEPLOY_DIR/.update-state/running}

# 更新のコマンドが動いている最中か（印のファイルのpidが生きている）
update_running() {
  [ -f "$UPDATE_RUNNING" ] || return 1
  _p=$(cat "$UPDATE_RUNNING" 2>/dev/null || true)
  case "$_p" in '' | *[!0-9]*) return 1 ;; esac
  # コンテナからはホストのpidにkillを送れないので、ホストの/procの有無で見る
  if [ -n "$HOST_ROOT" ]; then [ -d "$HOST_ROOT/proc/$_p" ]; else kill -0 "$_p" 2>/dev/null; fi
}

# 起動に失敗して止まった全録・worker・webのコンテナを、間を空けて起こし直す。
#   対象：エラーが残って止まっているもの（exited／dead。State.Errorがある）。利用者が止めたもの（エラーなし）、
#         作られていないもの（profileで外した、まだ作っていない）、更新の最中のものは起こさない
#   間隔：REVIVE_BASEから始めて回ごとに倍（60、120、240…秒。上限REVIVE_CAP）。REVIVE_MAX回で諦める（ログに残す）
#   動いていれば、数え直す
revive_failed() {
  _list=$(docker ps -a --filter label=com.docker.compose.project=mirune \
    --format '{{.Names}} {{.State}} {{.Label "com.docker.compose.service"}}' 2>/dev/null </dev/null) || return 0
  printf '%s\n' "$_list" | while read -r _name _state _svc; do
    case "$_svc" in mirakc-a | mirakc-b | worker | web) ;; *) continue ;; esac
    _f=$STATE_DIR/revive-$_svc
    case "$_state" in
      running)
        rm -f "$_f"
        continue
        ;;
      exited | dead) ;;
      *) continue ;;
    esac
    _err=$(docker inspect -f '{{.State.Error}}' "$_name" 2>/dev/null </dev/null || true)
    [ -n "$_err" ] || continue
    if update_running; then
      log "$_name は起動に失敗して止まっているが、更新の最中のため起こさない"
      continue
    fi
    _n=0 _last=0
    if [ -f "$_f" ]; then read -r _n _last <"$_f" || true; fi
    case "$_n" in '' | *[!0-9]*) _n=0 ;; esac
    case "$_last" in '' | *[!0-9]*) _last=0 ;; esac
    if [ "$_n" -ge "$REVIVE_MAX" ]; then
      # 諦めたことは1回だけ残す（数を1つ進めて、次の回から黙る）
      if [ "$_n" -eq "$REVIVE_MAX" ]; then
        log "$_name は起動に失敗し続けている（${REVIVE_MAX}回起こし直した）。これ以上は起こさない。原因を直してから docker start $_name を実行する"
        printf '%s %s\n' "$((REVIVE_MAX + 1))" "$_last" >"$_f"
      fi
      continue
    fi
    _wait=$REVIVE_BASE _i=1
    while [ "$_i" -lt "$_n" ] && [ "$_wait" -lt "$REVIVE_CAP" ]; do
      _wait=$((_wait * 2))
      _i=$((_i + 1))
    done
    [ "$_wait" -le "$REVIVE_CAP" ] || _wait=$REVIVE_CAP
    [ $((NOW - _last)) -ge "$_wait" ] || continue
    mkdir -p "$STATE_DIR"
    printf '%s %s\n' "$((_n + 1))" "$NOW" >"$_f"
    log "$_name は起動に失敗して止まっている（$_err）。起こし直す（$((_n + 1))/${REVIVE_MAX}回目）"
    docker start "$_name" >/dev/null 2>&1 </dev/null || log "$_name を起動できなかった"
  done
  return 0
}

missing=''
for kind in $(printf '%s' "$MARKERS" | tr ',' ' '); do
  path=$(storage_path "$kind")
  [ -n "$path" ] || continue
  marker_valid "$path/$MARKER" || missing="$missing $kind"
done
missing=${missing# }

# ディスクが見つからない間と、戻ったあとの確認（下）は、ディスクの見張りが起動を扱う。ここはそれ以外の起動の失敗
[ -n "$missing" ] || [ -f "$STATE_DIR/missing-since" ] || revive_failed
[ -n "$MARKERS" ] || exit 0

mkdir -p "$STATE_DIR"
since_file=$STATE_DIR/missing-since
notified_file=$STATE_DIR/notified-at
labels_file=$STATE_DIR/labels

# $1=種類（空白区切り）。呼び名を「、」でつなぐ
labels_of() {
  _out=''
  for _k in $1; do _out="${_out:+$_out、}$(storage_label "$_k")"; done
  printf '%s' "$_out"
}

# Miruneのコンテナ（composeの名前はmirune）。$1=サービス。動いていれば、そのコンテナのidを出す（なければ何も出さない）。
# dockerが失敗したときは、動いていないのと区別するために、失敗（1）を返す
running_container() {
  _out=$(docker ps --filter label=com.docker.compose.project=mirune --filter "label=com.docker.compose.service=$1" \
    --filter status=running -q 2>/dev/null </dev/null) || return 1
  printf '%s\n' "$_out" | head -n 1
}

# DiscordのWebhookに送る。$1=題 $2=本文 $3=色（coordinatorの通知と同じ。error=11805464、info=2450411）。
# Webhookが未設定か、データベースが動いていなければ送らない（失敗にする）
send_discord() {
  pg=$(running_container postgres) || pg=''
  if [ -z "$pg" ]; then
    log 'データベースが動いていないため、DiscordのWebhookを読めない。知らせない'
    return 1
  fi
  url=$(docker exec -e PGAPPNAME=mirune-watch "$pg" psql -U mirune -d mirune -Atc \
    "select value #>> '{}' from settings where key = 'notify.discord_webhook_url'" 2>/dev/null </dev/null || true)
  case "$url" in
    https://*) ;;
    *)
      log 'DiscordのWebhookが未設定のため、知らせない'
      return 1
      ;;
  esac
  body=$(mktemp)
  # 文に引用符と逆斜線は含めない（固定の文と置き場所の呼び名のみ）。メンションは許さない
  printf '{"username":"Mirune","allowed_mentions":{"parse":[]},"embeds":[{"title":"%s","description":"%s","color":%s,"timestamp":"%s"}]}\n' \
    "$1" "$2" "$3" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$body"
  if printf 'url = "%s"\n' "$url" | curl -fsS -m 20 -K - -H 'Content-Type: application/json' --data-binary "@$body" >/dev/null 2>&1; then
    rm -f "$body"
    return 0
  fi
  rm -f "$body"
  log 'Discordに送れなかった'
  return 1
}

# $1=始まりの時刻（UNIXの秒）。その後にcoordinatorが「録画用のディスクが見つかりません」を通知したか。
# 通知した=0、していない=1、確かめられない（データベースが動いていない・読めない）=2
coordinator_notified() {
  _pg=$(running_container postgres) || return 2
  [ -n "$_pg" ] || return 2
  _n=$(docker exec -e PGAPPNAME=mirune-watch "$_pg" psql -U mirune -d mirune -Atc \
    "select count(*) from notifications where kind = 'storage_missing' and created_at >= to_timestamp($1)" 2>/dev/null </dev/null) || return 2
  case "$_n" in
    '' | *[!0-9]*) return 2 ;;
    0) return 1 ;;
    *) return 0 ;;
  esac
}

# $1=コンテナの名前。起動した時刻（UNIXの秒）。読めなければ何も出さない
container_started_at() {
  _s=$(docker inspect -f '{{.State.StartedAt}}' "$1" 2>/dev/null </dev/null || true)
  _s=${_s%%.*}
  _s=${_s%Z}
  [ -n "$_s" ] || return 0
  date -u -d "${_s}Z" +%s 2>/dev/null || date -u -j -f '%Y-%m-%dT%H:%M:%S' "$_s" +%s 2>/dev/null || true
}

# $1=コンテナの名前 $2=見つからなかった種類（空白区切り） $3=見つからなくなった時刻。起こし直すべきなら成功。
# 見つからなかった置き場所をつないでいるコンテナだけが対象で、次のどちらかのとき：
#   - 中から目印が見えない（マウントされる前に起動した）
#   - ディスクが外れる前から動いている（古いマウントを握っていて、つなぎ直したディスクが見えない）
container_needs_restart() {
  _name=$1 _kinds=$2 _since=$3
  _mounts=$(docker inspect -f '{{range .Mounts}}{{.Source}} {{.Destination}}{{"\n"}}{{end}}' "$_name" 2>/dev/null </dev/null || true)
  _related=0
  for _k in $_kinds; do
    _src=$(storage_path "$_k")
    [ -n "$_src" ] || continue
    _dst=$(printf '%s\n' "$_mounts" | awk -v s="$_src" '$1 == s { print $2; exit }')
    [ -n "$_dst" ] || continue
    _related=1
    docker exec "$_name" test -f "$_dst/$MARKER" >/dev/null 2>&1 </dev/null || return 0
  done
  [ "$_related" = 1 ] || return 1
  _started=$(container_started_at "$_name")
  case "$_started" in '' | *[!0-9]*) return 1 ;; esac
  [ "$_started" -lt $((_since - STALE_AFTER)) ]
}

if [ -n "$missing" ]; then
  [ -f "$since_file" ] || printf '%s\n' "$NOW" >"$since_file"
  since=$(cat "$since_file")
  case "$since" in '' | *[!0-9]*) since=$NOW ;; esac
  printf '%s\n' "$missing" >"$labels_file"
  elapsed=$((NOW - since))
  log "録画用のディスクの目印が見つからない：$missing（${elapsed}秒）"
  if ! worker=$(running_container worker); then
    # dockerを使えない・一時的に失敗した：workerが動いているかが分からない。動いていないと読み違えない
    log 'dockerを使えないため、workerが動いているかを読めない。状態は残して、次の回に回す'
    exit 0
  fi
  how=stopped
  if [ -n "$worker" ]; then
    # Miruneが動いている：coordinatorが知らせる（二重に送らない）。ただし、待っても通知が出ていなければ、自分で知らせる
    # （動いている最中に外れたディスクは、コンテナの中では目印が見え続けることがあり、coordinatorが気づけない）
    [ "$elapsed" -ge $((NOTIFY_AFTER + COORD_GRACE)) ] || exit 0
    rc=0
    coordinator_notified "$since" || rc=$?
    if [ "$rc" -ne 1 ]; then exit 0; fi
    how=running
    log 'workerは動いているが、coordinatorの通知が出ていない。この見張りが知らせる'
  else
    [ "$elapsed" -ge "$NOTIFY_AFTER" ] || exit 0
  fi
  if [ -f "$notified_file" ] && [ $((NOW - $(cat "$notified_file"))) -lt "$REPEAT" ]; then exit 0; fi
  if [ "$how" = running ]; then
    text="録画用のディスクが見つかりません（$(labels_of "$missing")）。Miruneはまだ動作していますが、ディスクが外れているおそれがあります。録画サーバーで、ディスクの接続とマウントを確認してください。"
  else
    text="録画用のディスクが見つかりません（$(labels_of "$missing")）。ディスクが戻るまで、Miruneは全録と変換を停止しています。録画サーバーで、ディスクの接続とマウントを確認してください。"
  fi
  if send_discord '録画用のディスクが見つかりません' "$text" 11805464; then
    printf '%s\n' "$NOW" >"$notified_file"
    log '録画用のディスクが見つからないことを知らせた'
  fi
  exit 0
fi

# すべての目印がある。前の回に見つからなかったなら、置き場所が見えていないMiruneのコンテナを起こし直す
[ -f "$since_file" ] || exit 0
was=$(cat "$labels_file" 2>/dev/null || true)
since=$(cat "$since_file")
case "$since" in '' | *[!0-9]*) since=$NOW ;; esac
if ! listing=$(docker ps -a --filter label=com.docker.compose.project=mirune \
  --format '{{.Names}} {{.State}} {{.Label "com.docker.compose.service"}}' 2>/dev/null </dev/null); then
  # 一時的な失敗（dockerの起動し直しの最中など）：状態を消さず、次の回にやり直す
  log 'dockerを使えないため、コンテナの一覧を読めない。状態は残して、次の回に回す'
  exit 0
fi
log "録画用のディスクの目印が戻った：$was。Miruneのコンテナを確認する"
printf '%s\n' "$listing" |
  while read -r name state service; do
    case "$service" in
      mirakc-a | mirakc-b | worker | web) ;;
      *) continue ;;
    esac
    case "$state" in
      running | restarting)
        if container_needs_restart "$name" "$was" "$since"; then
          docker restart "$name" >/dev/null 2>&1 </dev/null || log "$name を起動し直せなかった"
          log "$name を起動し直した（置き場所が見えていない、または古いマウントのまま）"
        else
          log "$name は、置き場所が見えているため、そのままにする"
        fi
        ;;
      created)
        # 置き場所がなく、起動できなかったもの
        docker start "$name" >/dev/null 2>&1 </dev/null || log "$name を起動できなかった"
        ;;
      exited | dead)
        # 起動に失敗したもの（エラーが残っている）だけ起こす。利用者が止めたものは起こさない
        err=$(docker inspect -f '{{.State.Error}}' "$name" 2>/dev/null </dev/null || true)
        if [ -n "$err" ]; then
          docker start "$name" >/dev/null 2>&1 </dev/null || log "$name を起動できなかった"
        else
          log "$name は止まっている（利用者が停止したものかもしれない）ため、起こさない"
        fi
        ;;
    esac
  done
if [ -f "$notified_file" ]; then
  if send_discord '録画用のディスクが戻りました' "録画用のディスクが戻りました（$(labels_of "$was")）。全録を再開しました。" 2450411; then
    log '録画用のディスクが戻ったことを知らせた'
  fi
fi
rm -f "$since_file" "$notified_file" "$labels_file"
