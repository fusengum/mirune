#!/bin/sh
# 画面からのディスクの追加の作業を1件実行する（docs/design/disk-wizard.md §3）。POSIX sh。guard が3秒ごとに動かす。
#   1. guard が作業の途中で停止して running のまま残った行を、failed（disk_interrupted）にする
#   2. setup_tasks から disk-list・disk-format・disk-mount の queued の行を1件だけ取得して running にする
#   3. 入力の形を確かめ、使い捨ての特権コンテナ（disk-run.sh）で実行し、結果を同じ行に書く
# webとのあいだに通信路も待ち受けも持たない。データベースは postgres のコンテナの psql で読み書きする
# （値は psql の変数で渡し、文字列の連結でSQLを作らない）。入力はwebを信用せず、ここと disk-op.sh で確かめ直す。
# 試験のために差し替えられる環境変数：
#   MIRUNE_DEPLOY_DIR    deploy/ のディレクトリ（.env を読む）
#   MIRUNE_GUARD_IMAGE   特権コンテナのイメージ（guard と同じもの。compose が渡す）
#   DISK_LIST_TIMEOUT    一覧の時間の上限（秒。既定60）
#   DISK_WORK_TIMEOUT    フォーマット・マウントの時間の上限（秒。既定900）
#   DISK_STALE_AFTER     running のまま残った行を中断と見なすまでの秒数（既定1200。時間の上限より長くする）
#   DISK_POLL            実行の待ちの間隔（秒。既定1）
set -eu
umask 077

DEPLOY_DIR=${MIRUNE_DEPLOY_DIR:-$(cd "$(dirname "$0")/.." && pwd)}
ENV_FILE=$DEPLOY_DIR/.env
IMAGE=${MIRUNE_GUARD_IMAGE-}
LIST_TIMEOUT=${DISK_LIST_TIMEOUT:-60}
WORK_TIMEOUT=${DISK_WORK_TIMEOUT:-900}
STALE_AFTER=${DISK_STALE_AFTER:-1200}
POLL=${DISK_POLL:-1}
US=$(printf '\037')
KINDS="'disk-list','disk-format','disk-mount'"

log() { printf 'disk-task: %s\n' "$*"; }

# $1=鍵。.env の値（引用符を外す）
env_get() {
  [ -f "$ENV_FILE" ] || return 0
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}

[ -n "$IMAGE" ] || { log 'MIRUNE_GUARD_IMAGEがないため、何もしない'; exit 0; }

PG=$(docker ps --filter label=com.docker.compose.project=mirune --filter label=com.docker.compose.service=postgres \
  --filter status=running -q 2>/dev/null </dev/null | head -n 1) || exit 0
[ -n "$PG" ] || exit 0

# 標準入力のSQLを実行する。残りの引数は psql の -v（変数）
psql_run() {
  docker exec -i -e PGAPPNAME=mirune-guard "$PG" psql -U mirune -d mirune -X -q -v ON_ERROR_STOP=1 -At -F "$US" "$@"
}

# 1. 中断した行の片づけ
printf '%s\n' "UPDATE setup_tasks SET status = 'failed', error = 'guardが作業の途中で停止しました',
  result = '{\"kind\":\"failed\",\"reason\":\"disk_interrupted\"}'::jsonb, finished_at = now(), updated_at = now()
  WHERE kind IN ($KINDS) AND status = 'running' AND updated_at < now() - make_interval(secs => :stale);" |
  psql_run -v stale="$STALE_AFTER" >/dev/null 2>&1 || exit 0

# 2. 1件の取得。機種名の制御文字は ? にする（形の確かめで外れ、照合でも一致しない）
ROW=$(printf '%s\n' "UPDATE setup_tasks SET status = 'running', progress = '{\"phase\":\"checking\"}'::jsonb, updated_at = now()
  WHERE id = (SELECT id FROM setup_tasks WHERE status = 'queued' AND kind IN ($KINDS) ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
  RETURNING id, kind, coalesce(params->>'diskKey', ''), coalesce(params->>'purpose', ''),
    coalesce(regexp_replace(params->>'confirmModel', '[[:cntrl:]]', '?', 'g'), ''), coalesce(params->>'fsUuid', '');" |
  psql_run 2>/dev/null) || exit 0
[ -n "$ROW" ] || exit 0
IFS=$US read -r ID KIND KEY PURPOSE MODEL FSUUID <<EOF
$ROW
EOF
case "$ID" in '' | *[!0-9]*) exit 0 ;; esac

# $1=状態（done / failed） $2=結果のJSON $3=失敗の説明（doneなら空）
finish() {
  printf '%s\n' "UPDATE setup_tasks SET status = :'st', result = :'res'::jsonb, error = nullif(:'err', ''),
    progress = '{}'::jsonb, finished_at = now(), updated_at = now() WHERE id = :id;" |
    psql_run -v st="$1" -v res="$2" -v err="$3" -v id="$ID" >/dev/null || log "作業${ID}の結果を書き込めなかった"
}

# $1=理由（disk_*） $2=説明
finish_failed() {
  log "作業${ID}（${KIND}、${KEY:-鍵なし}）：失敗（$1：$2）"
  finish failed "{\"kind\":\"failed\",\"reason\":\"$1\"}" "$2"
}

# $1=段階（formatting / mounting / checking）
set_phase() {
  printf '%s\n' "UPDATE setup_tasks SET progress = jsonb_build_object('phase', :'ph'), updated_at = now() WHERE id = :id;" |
    psql_run -v ph="$1" -v id="$ID" >/dev/null 2>&1 || true
}

# 3. 入力の形の確かめ
valid_key() {
  case "$1" in wwn:?* | serial:?*) ;; *) return 1 ;; esac
  case "$1" in *[!0-9a-z._:-]*) return 1 ;; esac
  [ "${#1}" -le 135 ]
}
case "$KIND" in
  disk-list) set -- list ;;
  disk-format | disk-mount)
    valid_key "$KEY" || { finish_failed disk_invalid '鍵の形が違います'; exit 0; }
    case "$PURPOSE" in ring | archive) ;; *) finish_failed disk_invalid '用途が違います'; exit 0 ;; esac
    if [ "$KIND" = disk-format ]; then
      case "$MODEL" in '' | *'?'*) finish_failed disk_invalid '機種名の形が違います'; exit 0 ;; esac
      [ "${#MODEL}" -le 512 ] || { finish_failed disk_invalid '機種名が長すぎます'; exit 0; }
      set -- format "$KEY" "$PURPOSE" "$MODEL"
    else
      case "$FSUUID" in '' | *[!0-9a-f-]*) finish_failed disk_invalid 'UUIDの形が違います'; exit 0 ;; esac
      set -- mount "$KEY" "$PURPOSE" "$FSUUID"
    fi
    ;;
  *) exit 0 ;;
esac

# 保存先に登録済みのパス（コンテナの中）を、ホストのパスに読み替える。マウント先に選ばない
DATA_DIR=$(env_get MIRUNE_DATA_DIR)
DATA_DIR=${DATA_DIR:-/var/lib/mirune}
RING_ROOT=$(env_get MIRUNE_RING_ROOT)
RING_ROOT=${RING_ROOT:-$DATA_DIR/ring}
ARCHIVE_ROOT=$(env_get MIRUNE_ARCHIVE_ROOT)
ARCHIVE_ROOT=${ARCHIVE_ROOT:-$DATA_DIR/archive}
TAKEN=''
if PATHS=$(printf '%s\n' 'SELECT path FROM storages;' | psql_run 2>/dev/null); then
  TAKEN=$(printf '%s\n' "$PATHS" | awk -v r="${RING_ROOT%/}" -v a="${ARCHIVE_ROOT%/}" '
    index($0, "/srv/mirune/ring/") == 1 { printf "%s%s ", r, substr($0, 17) }
    index($0, "/srv/mirune/archive/") == 1 { printf "%s%s ", a, substr($0, 20) }')
fi

OUT=$(mktemp)
ERR=$(mktemp)
trap 'rm -f "$OUT" "$ERR"' EXIT
LIMIT=$WORK_TIMEOUT
[ "$1" != list ] || LIMIT=$LIST_TIMEOUT
log "作業${ID}（${KIND}、${KEY:-鍵なし}、${PURPOSE:-用途なし}）を開始する"
docker run --rm --privileged --pid=host --network=none --label "mirune.disk-task=$ID" \
  -e DISK_RING_ROOT="$RING_ROOT" -e DISK_ARCHIVE_ROOT="$ARCHIVE_ROOT" \
  -e DISK_UID="$(env_get MIRUNE_UID)" -e DISK_GID="$(env_get MIRUNE_GID)" \
  -e DISK_PROPAGATION="$(env_get MIRUNE_BIND_PROPAGATION)" -e DISK_TAKEN="$TAKEN" \
  "$IMAGE" sh /opt/mirune/disk-run.sh "$@" >"$OUT" 2>"$ERR" </dev/null &
RUN_PID=$!

ELAPSED=0
PHASE=checking
TIMED_OUT=0
while kill -0 "$RUN_PID" 2>/dev/null; do
  sleep "$POLL"
  ELAPSED=$((ELAPSED + POLL))
  _ph=$(sed -n 's/^@step \([a-z]*\)$/\1/p' "$OUT" | tail -n 1)
  if [ -n "$_ph" ] && [ "$_ph" != "$PHASE" ]; then
    PHASE=$_ph
    set_phase "$PHASE"
  elif [ $((ELAPSED % 30)) -eq 0 ]; then
    # 長いフォーマットの間も、中断と見なされないように時刻を進める
    set_phase "$PHASE"
  fi
  if [ "$ELAPSED" -ge "$LIMIT" ]; then
    TIMED_OUT=1
    for _c in $(docker ps -q --filter "label=mirune.disk-task=$ID" 2>/dev/null </dev/null); do
      docker kill "$_c" >/dev/null 2>&1 </dev/null || true
    done
    kill "$RUN_PID" 2>/dev/null || true
    break
  fi
done
RC=0
wait "$RUN_PID" || RC=$?

sed 's/^/disk-task: │ /' "$ERR" | tail -n 40
if [ "$TIMED_OUT" -eq 1 ]; then
  finish failed '{"kind":"failed","reason":"timeout"}' "${LIMIT}秒で終わらなかったため中止しました"
  log "作業${ID}：時間切れ"
  exit 0
fi
LAST=$(grep -v '^@step ' "$OUT" | tail -n 1)
case "$LAST" in
  '{"failed":"disk_'*)
    _reason=$(printf '%s' "$LAST" | sed -n 's/^{"failed":"\(disk_[a-z_]*\)".*/\1/p')
    _msg=$(printf '%s' "$LAST" | sed -n 's/.*"message":"\(.*\)"}$/\1/p')
    finish_failed "${_reason:-disk_failed}" "$_msg"
    ;;
  "{\"kind\":\"$KIND\""*)
    if [ "$RC" -eq 0 ]; then
      finish done "$LAST" ''
      log "作業${ID}：完了"
    else
      finish_failed disk_failed "終了の状態が${RC}でした"
    fi
    ;;
  *) finish_failed disk_failed "$(tail -n 1 "$ERR" | cut -c1-300)" ;;
esac
