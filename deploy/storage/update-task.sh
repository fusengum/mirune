#!/bin/sh
# 画面からの更新の作業を1件始める（docs/design/release-update.md §7.1）。POSIX sh。guard が3秒ごとに動かす（disk-task.shのあと）。
#   1. 実行役のコンテナ（mirune-updater）が動作しておらず、running のまま20分進んでいない update-* の行を、
#      failed（update_interrupted）にする。実行役のコンテナが残っていれば、その終了コードとログの末尾を結果に入れる
#   2. 実行役のコンテナが動作していれば、何もしない（同時に1件のみ）
#   3. setup_tasks から update-plan・update-apply・update-rollback の queued の行を1件だけ取得して running にする
#   4. 入力の形を確かめ、前の終わった実行役のコンテナを削除してから、実行役（update-run.sh）を切り離して起動する（-d。終了を待たない）
# 入力はwebを信用しない。バージョンは形を確かめ、真偽値はJSONの真偽値のみを受け付ける（文字列の"true"などは失敗にする）。
# URLは受け取らない（取得元は、実行役が動かすself-update.shが deploy/.env から自分で決める）。値はpsqlの変数で渡し、evalは使わない。
# 元のバージョンへの復元（update-rollback）の入力は { restoreDatabase: 真偽値, waitConvert?: 真偽値 } のみ。JSONの真偽値の
# trueのときのみデータベースを戻す（--restore-database）。それ以外の真偽値（false）は --keep-database。waitConvertが
# JSONのfalseなら --no-wait-convert を足す（ないときは待機する）。バージョンは受け取らない
# （戻す先は、実行役が動かすself-update.shが .update-state の記録から自分で決める）。
# 試験のために差し替えられる環境変数：
#   MIRUNE_GUARD_IMAGE    実行役のイメージ（guard と同じもの。compose が渡す）
#   MIRUNE_HOST_DEPLOY    ホストの deploy/ のパス（省略時は guard のコンテナの /deploy のマウントの元から調べる）
#   UPDATE_STALE_AFTER    running のまま残った行を中断と見なすまでの秒数（既定1200。実行役は30秒ごとに時刻を進める）
set -eu
umask 077

IMAGE=${MIRUNE_GUARD_IMAGE-}
STALE_AFTER=${UPDATE_STALE_AFTER:-1200}
US=$(printf '\037')
KINDS="'update-plan','update-apply','update-rollback'"
NAME=mirune-updater

log() { printf 'update-task: %s\n' "$*"; }

[ -n "$IMAGE" ] || exit 0

PG=$(docker ps --filter label=com.docker.compose.project=mirune --filter label=com.docker.compose.service=postgres \
  --filter status=running -q 2>/dev/null </dev/null | head -n 1) || exit 0
[ -n "$PG" ] || exit 0

# 標準入力のSQLを実行する。残りの引数は psql の -v（変数）
psql_run() {
  docker exec -i -e PGAPPNAME=mirune-guard "$PG" psql -U mirune -d mirune -X -q -v ON_ERROR_STOP=1 -At -F "$US" "$@"
}

# 実行役のコンテナの状態（running・exited など）。なければ空
updater_state() {
  docker inspect --format '{{.State.Status}}' "$NAME" 2>/dev/null </dev/null || true
}

# --- 1. 中断した行の片づけ ------------------------------------------------------

STALE=$(printf '%s\n' "SELECT id FROM setup_tasks WHERE kind IN ($KINDS) AND status = 'running'
  AND updated_at < now() - make_interval(secs => :stale) ORDER BY id;" | psql_run -v stale="$STALE_AFTER" 2>/dev/null) || exit 0
for _id in $STALE; do
  case "$_id" in '' | *[!0-9]*) continue ;; esac
  # その作業の実行役が動作していれば、データベースに書けないだけなので触れない
  _cid=$(docker ps -q --filter "label=mirune.update-task=$_id" --filter status=running 2>/dev/null </dev/null | head -n 1 || true)
  [ -z "$_cid" ] || continue
  _code=''
  _tail=''
  _old=$(docker ps -aq --filter "label=mirune.update-task=$_id" 2>/dev/null </dev/null | head -n 1 || true)
  if [ -n "$_old" ]; then
    _code=$(docker inspect --format '{{.State.ExitCode}}' "$_old" 2>/dev/null </dev/null || true)
    _tail=$(docker logs --tail 200 "$_old" 2>&1 </dev/null || true)
  fi
  case "$_code" in '' | *[!0-9]*) _code='' ;; esac
  printf '%s\n' "UPDATE setup_tasks SET status = 'failed', error = '更新の実行役が途中で停止しました',
    result = jsonb_build_object('kind', kind, 'outcome', 'failed', 'reason', 'update_interrupted',
      'code', nullif(:'code', '')::int, 'logTail', :'tail', 'warnings', '[]'::jsonb),
    finished_at = now(), updated_at = now()
    WHERE id = :id AND status = 'running' AND updated_at < now() - make_interval(secs => :stale);" |
    psql_run -v id="$_id" -v code="$_code" -v tail="$_tail" -v stale="$STALE_AFTER" >/dev/null 2>&1 || true
  log "作業${_id}：実行役が途中で停止したため、失敗にした"
done

# --- 2. 同時に1件のみ -----------------------------------------------------------

[ "$(updater_state)" != running ] || exit 0

# --- 3. 1件の取得 ----------------------------------------------------------------
# 真偽値は、JSONの値の文字列（true・false・"true" など）のまま受け取り、下で true・false のみを受け付ける
ROW=$(printf '%s\n' "UPDATE setup_tasks SET status = 'running', progress = '{\"phase\":\"starting\"}'::jsonb, updated_at = now()
  WHERE id = (SELECT id FROM setup_tasks WHERE status = 'queued' AND kind IN ($KINDS) ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
  RETURNING id, kind, coalesce(regexp_replace(params->>'version', '[[:cntrl:]]', '?', 'g'), ''),
    coalesce((params->'includeRecording')::text, ''), coalesce((params->'waitConvert')::text, ''),
    coalesce((params->'restoreDatabase')::text, '');" |
  psql_run 2>/dev/null) || exit 0
[ -n "$ROW" ] || exit 0
IFS=$US read -r ID KIND VERSION INCLUDE WAIT RESTORE <<EOF
$ROW
EOF
case "$ID" in '' | *[!0-9]*) exit 0 ;; esac

# $1=理由（update_*） $2=説明
finish_failed() {
  log "作業${ID}（${KIND}）：失敗（$1：$2）"
  printf '%s\n' "UPDATE setup_tasks SET status = 'failed', error = :'err',
    result = jsonb_build_object('kind', kind, 'outcome', 'failed', 'reason', :'reason', 'code', null, 'warnings', '[]'::jsonb),
    progress = '{}'::jsonb, finished_at = now(), updated_at = now() WHERE id = :id;" |
    psql_run -v err="$2" -v reason="$1" -v id="$ID" >/dev/null || log "作業${ID}の結果を書き込めなかった"
}

# --- 4. 入力の形の確かめ -----------------------------------------------------------

valid_version() {
  case "$1" in '' | *[!0-9.]* | .* | *. | *..*) return 1 ;; esac
  [ "${#1}" -le 20 ] || return 1
  # 数字.数字.数字 のみ
  printf '%s\n' "$1" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+'
}
# 復元はバージョンを受け取らない（記録から決める）
if [ "$KIND" != update-rollback ]; then
  valid_version "$VERSION" || { finish_failed update_invalid 'バージョンの形が違います'; exit 0; }
fi
case "$KIND" in
  update-plan) set -- plan "v$VERSION" ;;
  update-apply)
    case "$INCLUDE" in true | false) ;; *) finish_failed update_invalid '全録の選択の形が違います'; exit 0 ;; esac
    case "$WAIT" in true | false) ;; *) finish_failed update_invalid '変換の待機の選択の形が違います'; exit 0 ;; esac
    set -- apply "v$VERSION"
    # 全録の再作成は、利用者が選択したとき（JSONの真偽値のtrue）のみ
    [ "$INCLUDE" != true ] || set -- "$@" --include-recording
    [ "$WAIT" != false ] || set -- "$@" --no-wait-convert
    ;;
  update-rollback)
    # データベースを戻すのは、利用者が確認したとき（JSONの真偽値のtrue）のみ
    case "$RESTORE" in
      true) set -- rollback --restore-database ;;
      false) set -- rollback --keep-database ;;
      *) finish_failed update_invalid 'データベースの復元の選択の形が違います'; exit 0 ;;
    esac
    # 変換の待機の選択がない行は、待機する
    case "$WAIT" in '' | true) ;; false) set -- "$@" --no-wait-convert ;;
      *) finish_failed update_invalid '変換の待機の選択の形が違います'; exit 0 ;;
    esac
    ;;
  *) exit 0 ;;
esac

# ホストの deploy/ のパス：このguardのコンテナの /deploy のマウントの元
HOST_DEPLOY=${MIRUNE_HOST_DEPLOY-}
if [ -z "$HOST_DEPLOY" ]; then
  _self=$(docker ps -q --filter label=com.docker.compose.project=mirune --filter label=com.docker.compose.service=guard \
    --filter status=running 2>/dev/null </dev/null | head -n 1 || true)
  [ -z "$_self" ] || HOST_DEPLOY=$(docker inspect \
    --format '{{range .Mounts}}{{if eq .Destination "/deploy"}}{{.Source}}{{end}}{{end}}' "$_self" 2>/dev/null </dev/null || true)
fi
case "$HOST_DEPLOY" in
  /*) ;;
  *) finish_failed update_unavailable 'deployフォルダーの場所を読み取れません'; exit 0 ;;
esac
case "$HOST_DEPLOY" in
  *"$US"* | */../* | */.. | *'
'*) finish_failed update_unavailable 'deployフォルダーの場所の形が違います'; exit 0 ;;
esac

# 前の終わった実行役を削除する（終わったあとも、ログを見るために残している）
case "$(updater_state)" in
  '') ;;
  running) exit 0 ;;
  *) docker rm -f "$NAME" >/dev/null 2>&1 </dev/null || true ;;
esac

if [ "$KIND" = update-rollback ]; then
  log "作業${ID}（${KIND}、データベース：$([ "$RESTORE" = true ] && echo 復元する || echo 復元しない)）を開始する"
else
  log "作業${ID}（${KIND}、v${VERSION}、全録：$([ "$INCLUDE" = true ] && echo 含める || echo 含めない)）を開始する"
fi
if ! docker run -d --privileged --pid=host --network=host --name "$NAME" --label "mirune.update-task=$ID" \
  -v /var/run/docker.sock:/var/run/docker.sock -v "$HOST_DEPLOY:/deploy" \
  -e UPDATE_TASK_ID="$ID" -e UPDATE_HOST_DEPLOY="$HOST_DEPLOY" \
  "$IMAGE" sh /opt/mirune/update-run.sh "$@" >/dev/null 2>&1 </dev/null; then
  finish_failed update_unavailable '更新の実行役を起動できませんでした'
fi
