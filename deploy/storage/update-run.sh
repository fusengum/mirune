#!/bin/sh
# 画面からの更新の実行役（docs/design/release-update.md §7.1）。POSIX sh。
# guard（update-task.sh）が docker run -d --privileged --pid=host --network=host --name mirune-updater で起動する。
#   update-run.sh plan  v<版>
#   update-run.sh apply v<版> [--include-recording] [--no-wait-convert]
#   update-run.sh rollback --restore-database | --keep-database [--no-wait-convert]
# ホストの名前空間に入り（nsenter）、ホストの <deploy>/update/self-update.sh を、ホストのdockerで実行する。
# 標準入力は必ず /dev/null（確認の入力をしない。全録の再作成は --include-recording のときのみ。update.shは端末でないと再作成しない）。
# 進み具合（UPDATE_PROGRESS_FD の1行のJSON）を読んで setup_tasks.progress へ書き、30秒ごとに updated_at を進める。
# postgres が応答しない間は書き込みを飛ばす。終わったら result（結果、警告、ログの末尾200行）を書く。
# ログの全体は <deploy>/.update-state/last-update.log（見込みは last-plan.log、復元は last-rollback.log）。
# 復元（とwebが応答しないときの自動の復元）でデータベースを戻すと、この作業の行も戻る前の状態になる（行がない、
# または実行中のまま）。そのため、進み具合と結果を書く前に、最初に読んだ行がなければ同じidで作り直す。
# データベースを戻したときは、戻ったことで実行中のままになったほかの更新の行を、失敗（update_interrupted）にする。
# 変換の完了の待機の間は、行の入力（params.skipConvertWait）を数秒ごとに読み、管理者が「待機せずに続行する」を選択して
# いれば、<deploy>/.update-state/skip-convert-wait を置く（update.shが待機をやめる。docs/design/release-update.md §7.3）。
# 環境変数（update-task.sh が渡す）：
#   UPDATE_TASK_ID       setup_tasks の id
#   UPDATE_HOST_DEPLOY   ホストの deploy/ のパス
# 試験のために差し替えられる環境変数：
#   UPDATE_DEPLOY_MOUNT  このコンテナの中の deploy/（既定 /deploy。ホストの deploy/ をバインドしたもの）
#   UPDATE_NSENTER       ホストの名前空間に入るコマンド（既定 nsenter -t 1 -m -u -i -n --）
#   UPDATE_POLL          進み具合を読む間隔（秒。既定1）
#   UPDATE_TOUCH         updated_at を進める間隔（秒。既定30）
#   UPDATE_SKIP_POLL     待機の間に、待機をやめる依頼を読む間隔（秒。既定3）
set -u
umask 077

ID=${UPDATE_TASK_ID-}
HOST_DEPLOY=${UPDATE_HOST_DEPLOY-}
MOUNT=${UPDATE_DEPLOY_MOUNT:-/deploy}
POLL=${UPDATE_POLL:-1}
TOUCH=${UPDATE_TOUCH:-30}
SKIP_POLL=${UPDATE_SKIP_POLL:-3}
US=$(printf '\037')

log() { printf 'update-run: %s\n' "$*"; }

case "$ID" in '' | *[!0-9]*) log 'UPDATE_TASK_IDがありません'; exit 1 ;; esac
case "$HOST_DEPLOY" in /*) ;; *) log 'UPDATE_HOST_DEPLOYがありません'; exit 1 ;; esac

# --- データベース（postgres のコンテナの psql） -----------------------------------------

# 標準入力のSQLを実行する。残りの引数は psql の -v（変数）。postgres が見つからなければ失敗
psql_run() {
  _pg=$(docker ps --filter label=com.docker.compose.project=mirune --filter label=com.docker.compose.service=postgres \
    --filter status=running -q 2>/dev/null </dev/null | head -n 1)
  [ -n "$_pg" ] || return 1
  docker exec -i -e PGAPPNAME=mirune-updater "$_pg" psql -U mirune -d mirune -X -q -v ON_ERROR_STOP=1 -At -F "$US" "$@"
}

# 入力の形が違うときは、更新のコマンドを実行せずに失敗を書く（guardが中断と見なすまで待たせない）
fail_invalid() {
  log "$1"
  printf '%s\n' "UPDATE setup_tasks SET status = 'failed', error = :'err',
    result = jsonb_build_object('kind', kind, 'outcome', 'failed', 'reason', 'update_invalid', 'code', null, 'warnings', '[]'::jsonb),
    finished_at = now(), updated_at = now() WHERE id = :id AND status = 'running';" |
    psql_run -v err="$1" -v id="$ID" >/dev/null 2>&1 || true
  exit 1
}

# --- 引数の確かめ（guardが確かめた値を、もう一度確かめる） ---------------------------

MODE=${1-}
TAG=''
if [ "$MODE" = rollback ]; then
  shift
else
  TAG=${2-}
  [ "$#" -ge 2 ] && shift 2 || set --
  printf '%s\n' "$TAG" | grep -Eqx 'v[0-9]+\.[0-9]+\.[0-9]+' || fail_invalid "バージョンの形が違います：$TAG"
fi
case "$MODE" in
  plan)
    [ "$#" -eq 0 ] || fail_invalid '見込みに余分な引数があります'
    KIND=update-plan
    set -- --plan --to "$TAG"
    LOG_NAME=last-plan.log
    ;;
  apply)
    _inc=0
    _nowait=0
    for _a in "$@"; do
      case "$_a" in
        --include-recording) _inc=1 ;;
        --no-wait-convert) _nowait=1 ;;
        *) fail_invalid "知らない引数です：$_a" ;;
      esac
    done
    KIND=update-apply
    set -- --yes --to "$TAG"
    [ "$_inc" -eq 0 ] || set -- "$@" --include-recording
    [ "$_nowait" -eq 0 ] || set -- "$@" --no-wait-convert
    LOG_NAME=last-update.log
    ;;
  rollback)
    [ "$#" -ge 1 ] && [ "$#" -le 2 ] || fail_invalid 'データベースの復元の選択がありません'
    case "$1" in
      --restore-database | --keep-database) ;;
      *) fail_invalid "知らない引数です：$1" ;;
    esac
    _db=$1
    _nowait=0
    if [ "$#" -eq 2 ]; then
      [ "$2" = --no-wait-convert ] || fail_invalid "知らない引数です：$2"
      _nowait=1
    fi
    KIND=update-rollback
    set -- --rollback --yes "$_db"
    [ "$_nowait" -eq 0 ] || set -- "$@" --no-wait-convert
    LOG_NAME=last-rollback.log
    ;;
  *) fail_invalid "知らない作業です：$MODE" ;;
esac

# --- 状態のディレクトリとログ --------------------------------------------------------

STATE=$MOUNT/.update-state
mkdir -p "$STATE" 2>/dev/null || true
chmod 700 "$STATE" 2>/dev/null || true
LOG=$STATE/$LOG_NAME
# 前回の復元の結果を、この作業の結果と取り違えないよう消す（self-update.shも始めに消す）
[ "$KIND" = update-plan ] || rm -f "$STATE/last-rollback"
WORK=$(mktemp -d)
PROG=$WORK/progress
OUT=$WORK/out
: >"$PROG"
: >"$OUT"
: >"$LOG" 2>/dev/null || LOG=$WORK/log
trap 'rm -rf "$WORK"' EXIT

# ホストの名前空間で実行するコマンド
NSENTER=${UPDATE_NSENTER:-nsenter -t 1 -m -u -i -n --}

# 復元の行き先の表示（記録のバージョン）
if [ "$KIND" = update-rollback ]; then
  for _rec in "$STATE/previous-release.new" "$STATE/previous-release"; do
    [ -f "$_rec" ] || continue
    TAG=v$(sed -n 's/^version=//p' "$_rec" | head -n 1 | tr -cd '0-9A-Za-z.+-' | cut -c1-40)
    break
  done
  [ "$TAG" != v ] || TAG=''
fi

# この作業の行（データベースを戻したあとに作り直すため、最初に読んでおく）。kind・params・created_by・created_at
ROW_KIND=$KIND
ROW_PARAMS='{}'
ROW_BY=''
ROW_CREATED=''
if [ "$KIND" != update-plan ]; then
  _row=$(printf '%s\n' "SELECT params::text, coalesce(created_by::text, ''), created_at::text FROM setup_tasks WHERE id = :id;" |
    psql_run -v id="$ID" 2>/dev/null || true)
  if [ -n "$_row" ]; then
    IFS=$US read -r ROW_PARAMS ROW_BY ROW_CREATED <<EOF
$_row
EOF
  fi
fi

# 最初に読んだ行が、データベースを戻したことでなくなっていれば、同じidで作り直す（画面が同じ番号で読み続けられるように）。
# 標準出力に、続けて実行するSQLの前に置く文を出す
ensure_row_sql() {
  [ "$KIND" != update-plan ] && [ -n "$ROW_CREATED" ] || return 0
  printf '%s\n' "WITH ins AS (
    INSERT INTO setup_tasks (id, kind, params, status, created_by, created_at, updated_at)
    OVERRIDING SYSTEM VALUE
    VALUES (:id, :'rowkind', :'rowparams'::jsonb, 'running',
      (SELECT u.id FROM users u WHERE u.id = nullif(:'rowby', '')::bigint), :'rowcreated'::timestamptz, now())
    ON CONFLICT (id) DO NOTHING RETURNING id)
  SELECT setval(pg_get_serial_sequence('setup_tasks', 'id'),
    greatest((SELECT max(id) FROM setup_tasks), (SELECT id FROM ins))) FROM ins;"
}

# --- 進み具合 ------------------------------------------------------------------------

# 段の一覧（1行に「鍵 状態」）、警告（1行に1つのJSONの文字列）
STEPS=$WORK/steps
WARNS=$WORK/warnings
: >"$STEPS"
: >"$WARNS"
MESSAGE=null
# 変換の完了の待機の間の状況（{"active":N,"etaSec":S}）。待機していなければnull
CONVERT_WAIT=null
# 実行中の段の鍵と、待機をやめる印を置いたか
CUR_STEP=''
SKIP_SENT=0
PHASE=running
WEB_DOWN=''
END_STATE=''
END_CODE=''
LAST_STEP=''
READ_LINES=0

# $1=値。JSONの文字列（json_stringが書いた形）なら成功
is_json_string() {
  printf '%s\n' "$1" | grep -Eqx '"([^"\\]|\\.)*"'
}

# $1=鍵 $2=状態。段の状態を変える（なければ末尾に足す）
set_step() {
  if grep -q "^$1 " "$STEPS"; then
    awk -v k="$1" -v s="$2" '$1 == k { $2 = s } { print }' "$STEPS" >"$STEPS.tmp" && mv "$STEPS.tmp" "$STEPS"
  else
    printf '%s %s\n' "$1" "$2" >>"$STEPS"
  fi
}

# $1=進み具合の1行。段・警告・終わりを読み取る
read_line() {
  _key=$(printf '%s' "$1" | sed -n 's/^{"step":"\([a-z][a-z-]*\)".*/\1/p')
  _st=$(printf '%s' "$1" | sed -n 's/^{"step":"[a-z-]*","state":"\([a-z]*\)".*/\1/p')
  [ -n "$_key" ] && [ -n "$_st" ] || return 0
  [ "${#_key}" -le 40 ] || return 0
  _label=$(printf '%s' "$1" | sed -n 's/^{"step":"[a-z-]*","state":"[a-z]*","label":\(".*"\)}$/\1/p')
  is_json_string "$_label" || _label=''
  if [ "$_key" = end ]; then
    END_STATE=$_st
    END_CODE=$(printf '%s' "$1" | sed -n 's/.*"code":\([0-9]*\).*/\1/p')
    LAST_STEP=$(printf '%s' "$1" | sed -n 's/.*"lastStep":"\([a-z][a-z-]*\)".*/\1/p')
    return 0
  fi
  case "$_st" in
    waiting)
      # 変換の完了の待機の間の状況（update.shのconvert_wait_progress）。段は変えない
      _wa=$(printf '%s' "$1" | sed -n 's/^{"step":"convert-wait","state":"waiting","active":\([0-9]\{1,6\}\),"etaSec":.*/\1/p')
      _we=$(printf '%s' "$1" | sed -n 's/.*,"etaSec":\([0-9]\{1,9\}\)}$/\1/p')
      case "$1" in *',"etaSec":null}') _we=null ;; esac
      if [ -n "$_wa" ] && [ -n "$_we" ]; then CONVERT_WAIT="{\"active\":$_wa,\"etaSec\":$_we}"; fi
      ;;
    running)
      CUR_STEP=$_key
      [ "$_key" = convert-wait ] || CONVERT_WAIT=null
      # 新しい段が始まったら、前の実行中の段は終わったものとする（self-update.shは段の終わりを書かない）
      awk '$2 == "running" { $2 = "done" } { print }' "$STEPS" >"$STEPS.tmp" && mv "$STEPS.tmp" "$STEPS"
      set_step "$_key" running
      [ -z "$_label" ] || MESSAGE=$_label
      # 本体の再作成と、復元のデータベースの復元（web・workerを停止する）の間は、webが停止する
      case "$_key" in
        recreate | db-restore)
          PHASE=restarting
          [ -n "$WEB_DOWN" ] || WEB_DOWN=$(date -u +%Y-%m-%dT%H:%M:%SZ)
          ;;
        *) PHASE=running ;;
      esac
      ;;
    done)
      set_step "$_key" done
      [ "$_key" != convert-wait ] || CONVERT_WAIT=null
      ;;
    failed)
      set_step "$_key" failed
      [ -z "$_label" ] || MESSAGE=$_label
      ;;
    warning) [ -z "$_label" ] || printf '%s\n' "$_label" >>"$WARNS" ;;
  esac
}

steps_json() {
  awk 'BEGIN { printf "[" } NF == 2 { printf "%s{\"key\":\"%s\",\"state\":\"%s\"}", (n++ ? "," : ""), $1, $2 } END { printf "]" }' "$STEPS"
}
warnings_json() {
  awk 'BEGIN { printf "[" } NF { printf "%s%s", (n++ ? "," : ""), $0 } END { printf "]" }' "$WARNS"
}

# 進み具合を書く（書けなければ飛ばす）
write_progress() {
  _wd=null
  [ -z "$WEB_DOWN" ] || _wd="\"$WEB_DOWN\""
  _p=$(printf '{"phase":"%s","steps":%s,"message":%s,"toVersion":"%s","webDownSince":%s,"warningCount":%s,"convertWait":%s}' \
    "$PHASE" "$(steps_json)" "$MESSAGE" "${TAG#v}" "$_wd" "$(grep -c . "$WARNS" || true)" "$CONVERT_WAIT")
  { ensure_row_sql; printf '%s\n' "UPDATE setup_tasks SET progress = :'p'::jsonb, updated_at = now() WHERE id = :id AND status = 'running';"; } |
    psql_run -v p="$_p" -v id="$ID" -v rowkind="$ROW_KIND" -v rowparams="$ROW_PARAMS" -v rowby="$ROW_BY" \
      -v rowcreated="$ROW_CREATED" >/dev/null 2>&1 || true
}

# 変換の完了の待機の間に、管理者の「待機せずに続行する」（params.skipConvertWaitがJSONのtrue）を読み、あれば印を置く。
# 印は1回のみ置く（update.shが読んで消す）。データベースが応答しなければ、次の機会に読む
check_skip() {
  [ "$KIND" != update-plan ] && [ "$CUR_STEP" = convert-wait ] && [ "$SKIP_SENT" -eq 0 ] || return 0
  _sk=$(printf '%s\n' "SELECT (params->'skipConvertWait') = 'true'::jsonb FROM setup_tasks WHERE id = :id;" |
    psql_run -v id="$ID" 2>/dev/null || true)
  [ "$_sk" = t ] || return 0
  SKIP_SENT=1
  : >"$STATE/skip-convert-wait" 2>/dev/null || { SKIP_SENT=0; return 0; }
  log "作業${ID}：変換の完了の待機をやめる依頼を受けた"
}

# 新しく書かれた進み具合の行を読む。読んだら成功
read_new() {
  _total=$(wc -l <"$PROG" | tr -d ' ')
  [ "$_total" -gt "$READ_LINES" ] || return 1
  sed -n "$((READ_LINES + 1)),${_total}p" "$PROG" >"$WORK/new"
  READ_LINES=$_total
  while IFS= read -r _line; do read_line "$_line"; done <"$WORK/new"
  return 0
}

# --- 実行 ----------------------------------------------------------------------------

log "作業${ID}：${HOST_DEPLOY}/update/self-update.sh $*"
write_progress
# 標準入力は /dev/null。見込みは標準出力が見込みのJSON、ログは標準エラー。実行は両方をログへ
# shellcheck disable=SC2086 # NSENTERはコマンドと引数の並び
if [ "$KIND" = update-plan ]; then
  $NSENTER env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/root UPDATE_PROGRESS_FD=3 \
    sh "$HOST_DEPLOY/update/self-update.sh" "$@" 3>>"$PROG" >"$OUT" 2>"$LOG" </dev/null &
else
  $NSENTER env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/root UPDATE_PROGRESS_FD=3 \
    sh "$HOST_DEPLOY/update/self-update.sh" "$@" 3>>"$PROG" >"$LOG" 2>&1 </dev/null &
fi
PID=$!

SINCE=0
SKIP_SINCE=0
while kill -0 "$PID" 2>/dev/null; do
  sleep "$POLL"
  SINCE=$((SINCE + POLL))
  SKIP_SINCE=$((SKIP_SINCE + POLL))
  if [ "$SKIP_SINCE" -ge "$SKIP_POLL" ]; then
    check_skip
    SKIP_SINCE=0
  fi
  if read_new || [ "$SINCE" -ge "$TOUCH" ]; then
    write_progress
    SINCE=0
  fi
done
RC=0
wait "$PID" || RC=$?
read_new || true

# --- 結果 ----------------------------------------------------------------------------

case "$RC" in
  0) OUTCOME=done ;;
  2) OUTCOME=warning ;;
  *) OUTCOME=failed ;;
esac
[ -n "$LAST_STEP" ] || LAST_STEP=$(awk 'NF == 2 { k = $1 } END { print k }' "$STEPS")
PENDING=false
RECREATED=false
if [ "$KIND" = update-apply ] && [ -f "$STATE/last-result" ]; then
  [ "$(sed -n 's/^recording_pending=//p' "$STATE/last-result" | tail -n 1)" != 1 ] || PENDING=true
  [ "$(sed -n 's/^recording_recreated=//p' "$STATE/last-result" | tail -n 1)" != 1 ] || RECREATED=true
fi
# 復元の結果（self-update.shが書く。この実行の初めに消している）。自動の復元か、データベースを戻したか
ROLLED_BACK=false
ROLLBACK_TO=''
DB_RESTORED=false
if [ "$KIND" != update-plan ] && [ -f "$STATE/last-rollback" ]; then
  _rb_code=$(sed -n 's/^code=//p' "$STATE/last-rollback" | tail -n 1)
  case "$_rb_code" in 0 | 2) ROLLED_BACK=true ;; esac
  ROLLBACK_TO=$(sed -n 's/^version=//p' "$STATE/last-rollback" | tail -n 1 | tr -cd '0-9A-Za-z.+-' | cut -c1-40)
  [ "$(sed -n 's/^database_restored=//p' "$STATE/last-rollback" | tail -n 1)" != 1 ] || DB_RESTORED=true
fi
PLAN=''
if [ "$KIND" = update-plan ] && [ "$RC" -eq 0 ]; then
  PLAN=$(tail -n 1 "$OUT")
  case "$PLAN" in '{'*'}') ;; *) PLAN=''; OUTCOME=failed ;; esac
fi
TAIL=$(tail -n 200 "$LOG" 2>/dev/null || true)
ERR=''
REASON=''
if [ "$OUTCOME" = failed ]; then
  REASON=update_failed
  ERR=$(grep '^エラー：' "$LOG" 2>/dev/null | tail -n 1 | sed 's/^エラー：//' | cut -c1-500 || true)
  [ -n "$ERR" ] || ERR="更新のコマンドが終了の状態${RC}で終わりました"
fi
STATUS=done
[ "$OUTCOME" != failed ] || STATUS=failed

# $1=見込みのJSON（なければ空）。結果を書く。書けなければ失敗（呼び出し側が待ってやり直す）
write_result() {
  # 見込みは、psqlの変数をそのままjsonbにする（空の文字列をjsonbにしないよう、ここで形を決める）
  _extra='{}'
  [ -z "$1" ] || _extra="{\"plan\":$1}"
  {
    ensure_row_sql
    printf '%s\n' "UPDATE setup_tasks SET status = :'st', error = nullif(:'err', ''),
    result = jsonb_build_object('kind', :'kind', 'outcome', :'outcome', 'reason', nullif(:'reason', ''),
      'code', :code::int, 'lastStep', nullif(:'last', ''), 'warnings', :'warns'::jsonb,
      'recordingPending', :pending, 'recordingRecreated', :recreated, 'logTail', :'tail',
      'rolledBack', :rolledback, 'rolledBackTo', nullif(:'rollbackto', ''), 'databaseRestored', :dbrestored) || :'extra'::jsonb,
    finished_at = now(), updated_at = now()
    WHERE id = :id;"
    # データベースを戻すと、戻した時点で実行中だったほかの更新の行が、実行中のまま残る。ほかの作業（初期設定の作業など）の
    # 待ち・実行中の行も、キューを空にしたので（update.sh）実行されないまま残る。どちらも失敗にする
    [ "$DB_RESTORED" != true ] || printf '%s\n' "UPDATE setup_tasks SET status = 'failed',
      error = 'データベースを更新の前の状態に復元したため、この作業の記録は残っていません',
      result = jsonb_build_object('kind', kind, 'outcome', 'failed', 'reason', 'update_interrupted', 'code', null,
        'warnings', '[]'::jsonb),
      finished_at = now(), updated_at = now()
      WHERE id <> :id AND kind IN ('update-plan', 'update-apply', 'update-rollback') AND status IN ('queued', 'running');
    UPDATE setup_tasks SET status = 'failed',
      error = 'データベースを更新の前の状態に復元したため、この作業は中断しました。もう一度実行してください',
      finished_at = now(), updated_at = now()
      WHERE kind NOT IN ('update-plan', 'update-apply', 'update-rollback') AND status IN ('queued', 'running');"
  } |
    psql_run -v st="$STATUS" -v err="$ERR" -v kind="$KIND" -v outcome="$OUTCOME" -v reason="$REASON" -v code="$RC" \
      -v last="$LAST_STEP" -v warns="$(warnings_json)" -v pending="$PENDING" -v recreated="$RECREATED" \
      -v tail="$TAIL" -v extra="$_extra" -v id="$ID" -v rolledback="$ROLLED_BACK" -v rollbackto="$ROLLBACK_TO" \
      -v dbrestored="$DB_RESTORED" -v rowkind="$ROW_KIND" -v rowparams="$ROW_PARAMS" -v rowby="$ROW_BY" \
      -v rowcreated="$ROW_CREATED" >/dev/null 2>&1
}
write_progress
_tries=0
until write_result "$PLAN"; do
  _tries=$((_tries + 1))
  if [ "$_tries" -eq 3 ]; then
    # 3回続けて書けないときは、読めない形の値（見込み、警告）を外して書く。見込みがなければ失敗として書く
    : >"$WARNS"
    if [ -n "$PLAN" ]; then
      PLAN=''
      OUTCOME=failed STATUS=failed REASON=update_failed ERR='見込みの形が不正です'
    fi
  fi
  [ "$_tries" -lt 120 ] || { log "作業${ID}：結果を書き込めなかった"; break; }
  sleep 10
done

# 所有者を deploy/ の所有者に戻す（rootで書いたログ）
_owner=$(ls -nd "$MOUNT" 2>/dev/null | awk '{ print $3 ":" $4 }')
case "$_owner" in '' | 0:* | :*) ;; *) chown "$_owner" "$LOG" 2>/dev/null || true ;; esac

log "作業${ID}：${OUTCOME}（終了の状態${RC}）"
# docker logs で読めるよう、ログの末尾をこのコンテナの出力に残す
printf '%s\n' "$TAIL" | tail -n 200
exit 0
