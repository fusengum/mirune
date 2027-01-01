#!/bin/sh
# Miruneの初期化コマンド。録画サーバー（VMのホスト）で、rootかdockerグループの利用者が実行する。
#   cd deploy && ./reset/reset.sh --dry-run    # 削除されるものの一覧だけを表示します（何も変更しません）
#   cd deploy && ./reset/reset.sh              # 一覧を見て、このマシンの名前を入力すると初期化します
#
# 全録の環境を、初期設定ウィザードが始まる状態に戻します。録画した番組（DR（放送画質）、変換済み、残した番組のコピー）と
# 番組の記録をすべて削除します。取り消しできません。コンテナ、イメージ、deploy/.env、利用者の一覧は残します。
# 順番：止める → 控える → 削除する → 初期の状態へ → 起こす → 確かめる。
# docker composeのdown、-v、引数なしのup / stopは使いません（録画を巻き込まないため）。
# ファイルの削除はシェルでは行いません（rmを使わず、resetサービスの管理コマンドが名前の形を確かめて削除します）。
# 設計は docs/design/reset.md、手順書は docs/runbook/reset.md。

set -eu

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../update/lib.sh
. "$SCRIPT_DIR/../update/lib.sh"
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"

DEPLOY_DIR=${DEPLOY_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}
# 起こしたあとに、画面が応えるのを待つ秒数
WEB_WAIT=${RESET_WEB_WAIT:-90}
# 画面のポートは deploy/.env のMIRUNE_HTTP_PORT（インストーラーが書く。既定8730）
WEB_PORT=$(sed -n 's/^MIRUNE_HTTP_PORT=//p' "$DEPLOY_DIR/.env" 2>/dev/null | tail -n 1 | tr -d '"' || true)
WEB_URL=${RESET_WEB_URL:-http://127.0.0.1:${WEB_PORT:-8730}}

DRY_RUN=0
YES_DELETE=0
HOST_ARG=''
DELETE_KEPT=0
NO_BACKUP=0
PURGE_BACKUPS=0

usage() {
  cat <<'USAGE'
使用方法：./reset/reset.sh [オプション]

  全録の環境を、初期設定ウィザードが始まる状態に初期化します。
  録画した番組（DR（放送画質）、変換済み、残した番組のコピー）と番組の記録をすべて削除します。取り消しできません。
  マシン・チューナー・保存先・局・通知などの設定も初期値に戻ります。
  コンテナ、イメージ、deploy/.env、利用者の一覧、既存のバックアップは残ります。

オプション：
  --dry-run                   削除されるものの一覧を表示して終了します（何も変更しません）
  --yes-delete-all-recordings  対話の確認を省きます。--hostも必要です（端末から実行しないとき用）
  --hostホスト名             このマシンの名前（hostnameの出力）。--yes-delete-all-recordingsと一緒に指定します
  --delete-kept-programs      残した番組があっても削除します（対話なしのときに必要）
  --no-backup                 直前のバックアップを作成しません（DBの控えがない状態で進みます）
  --purge-backups             既存のバックアップもすべて削除します（直前に取る1本は残します）
  -f, --compose-file一覧     COMPOSE_FILEと同じ形式（例compose.yml:compose.local.yml:compose.nvidia.yml）。
                              省略時は環境変数COMPOSE_FILE、deploy/.env のCOMPOSE_FILE（インストーラーが書く）、compose.ymlの順
  -h, --help                  この説明を表示します

deploy/.no-reset があるマシンでは、一覧も表示せずに停止します（本番を保護する印。解除するときは利用者が手動で削除します）。

終了コード：0=完了、1=停止した、2=完了したが確認が必要な点がある
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --yes-delete-all-recordings) YES_DELETE=1; shift ;;
    --host)
      [ "$#" -ge 2 ] || { echo 'エラー：--hostにはホスト名が必要です。' >&2; exit 1; }
      HOST_ARG=$2
      shift 2
      ;;
    --delete-kept-programs) DELETE_KEPT=1; shift ;;
    --no-backup) NO_BACKUP=1; shift ;;
    --purge-backups) PURGE_BACKUPS=1; shift ;;
    -f | --compose-file)
      [ "$#" -ge 2 ] || { echo 'エラー：--compose-fileには値が必要です。' >&2; exit 1; }
      COMPOSE_FILE=$2
      export COMPOSE_FILE
      shift 2
      ;;
    -h | --help) usage; exit 0 ;;
    *) echo "エラー：知らないオプションです：$1" >&2; usage >&2; exit 1 ;;
  esac
done

# --- 本番を守る印（何かを呼ぶ前に） -----------------------------------------

if no_reset_marked "$DEPLOY_DIR"; then
  echo 'このマシンは初期化を禁止しています（deploy/.no-reset があります）。' >&2
  echo '初期化してよいマシンであれば、deploy/.no-reset を削除してから、もう一度実行してください。' >&2
  exit 1
fi

# --- 進み具合の表示 -------------------------------------------------------

CURRENT='（開始前）'
DONE=''
FINISHED=0
TMP_FILES=''
# 画面・変換・全録を止めたか（止めたあとで中止したときに、元に戻す方法を伝える）
STOPPED=0
# 削除を始めたか（始めたあとは元に戻せない）
IRREVERSIBLE=0
# 全録側で止める・起こすサービス（mirakc-bは、この構成で有効なときだけ）
MIRAKC_SERVICES='mirakc-a'

step() {
  CURRENT=$1
  say ''
  say "== $1"
}

step_done() {
  DONE="$DONE  ・$CURRENT
"
}

die() {
  printf 'エラー：%s\n' "$*" >&2
  exit 1
}

# shellcheck disable=SC2329 # trap（EXIT）から呼ばれる
on_exit() {
  rc=$?
  # shellcheck disable=SC2086
  [ -z "$TMP_FILES" ] || rm -f $TMP_FILES
  if [ "$rc" -ne 0 ] && [ "$FINISHED" -eq 0 ]; then
    say ''
    say "初期化を途中で中止しました（終了コード$rc）。"
    say '完了した手順：'
    if [ -n "$DONE" ]; then printf '%s' "$DONE"; else say '  （なし）'; fi
    say "中止した手順：$CURRENT"
    if [ "$IRREVERSIBLE" -eq 1 ]; then
      say '録画と記録の削除を開始しているため、取り消しできません。原因を修正してから、同じコマンドをもう一度実行して最後まで進めてください（完了した手順は、何も実行せずにスキップします）。'
      say '画面・変換・全録は、停止したままです（最後まで進むと起動します）。'
    elif [ "$STOPPED" -eq 1 ]; then
      say 'まだ何も削除していません。やめる場合は、次のコマンドで元の状態に復元できます。'
      say '  docker compose start web worker'
      say "  docker compose --profile '*' start $MIRAKC_SERVICES"
      say '続行する場合は、原因を修正してから、もう一度実行してください。'
    else
      say '何も変更していません。'
    fi
  fi
}
trap on_exit EXIT
trap 'exit 130' INT TERM HUP

# --- dockerの呼び出し ----------------------------------------------------
# stdinをdockerに渡さない（確認の入力を読み取られないように）

compose() { docker compose "$@" </dev/null; }
# 全録（プロファイルrecording）も対象にする
compose_all() { docker compose --profile '*' "$@" </dev/null; }

# 初期化の管理コマンド（rootのresetサービス）。workerと同じイメージで、置き場とDB・Redisにつなぐ
mirune_reset() { compose run --rm --no-deps -T reset admin reset "$@"; }
# それ以外の管理コマンド（workerのユーザーで動くadminサービス）
mirune_admin() { compose run --rm --no-deps -T admin admin "$@"; }

# --- 前提の確認 ----------------------------------------------------------

cd "$DEPLOY_DIR"

step '前提の確認'
command -v docker >/dev/null 2>&1 || die 'dockerコマンドが見つかりません。'
[ -f compose.yml ] || die "compose.ymlが見つかりません（$DEPLOY_DIR）。deployディレクトリで実行してください。"
docker info >/dev/null 2>&1 </dev/null || die 'Dockerに接続できません。rootかdockerグループの利用者で実行してください。'
HOST_NAME=$(hostname)
[ -n "$HOST_NAME" ] || die 'このマシンの名前（hostname）の読み取りに失敗しました。'
say "このマシン：$HOST_NAME"
say "composeファイル：${COMPOSE_FILE:-（環境変数なし。deploy/.env のCOMPOSE_FILEかcompose.yml）}"

RESET_CONFIG=$(mktemp)
PLAN_FILE=$(mktemp)
TMP_FILES="$RESET_CONFIG $PLAN_FILE"
compose config reset >"$RESET_CONFIG" || die 'compose.ymlにresetサービスがありません。リポジトリを更新して（./update/update.sh）から実行してください。'
WORKER_IMAGE=$(sed -n 's/^[[:space:]]*image:[[:space:]]*//p' "$RESET_CONFIG" | head -n 1)
if [ -n "$WORKER_IMAGE" ] && ! docker image inspect "$WORKER_IMAGE" >/dev/null 2>&1 </dev/null; then
  die "workerのイメージ（$WORKER_IMAGE）がありません。./update/update.sh でbuildしてから、もう一度実行してください。"
fi
for s in postgres redis; do
  [ -n "$(compose ps -q --status running "$s" 2>/dev/null || true)" ] ||
    die "${s}が動作していません。docker compose up -d --wait --no-deps postgres redisで起動してから、もう一度実行してください。"
done
step_done

# --- 1. 削除されるものの一覧 -------------------------------------------------

# 置き場の空き（ホスト側。キロバイト）。前後で比べる
RING_DIR=$(volume_source /srv/mirune/ring <"$RESET_CONFIG" || true)
ARCHIVE_DIR=$(volume_source /srv/mirune/archive <"$RESET_CONFIG" || true)
free_kb() {
  [ -n "$1" ] && [ -d "$1" ] || return 0
  df -P "$1" 2>/dev/null </dev/null | df_available_kb || true
}
RING_FREE_BEFORE=$(free_kb "$RING_DIR")
ARCHIVE_FREE_BEFORE=$(free_kb "$ARCHIVE_DIR")

step "初期化で削除されるもの（このマシン：$HOST_NAME）"
PURGE_ARG=''
[ "$PURGE_BACKUPS" -eq 0 ] || PURGE_ARG='--purge-backups'
# shellcheck disable=SC2086
mirune_reset plan --json $PURGE_ARG >"$PLAN_FILE" || die '削除されるものの一覧を作成できませんでした（DBに接続できないか、workerのイメージが古い可能性があります）。'
plan_is_valid "$PLAN_FILE" || die '削除されるものの一覧の読み取りに失敗しました。workerのイメージが古い可能性があります（./update/update.sh で更新してください）。'
KEPT_COUNT=$(json_number "$PLAN_FILE" keptPrograms)
USERS_BEFORE=$(json_number "$PLAN_FILE" users)

plan_lines "$PLAN_FILE"
if [ "$NO_BACKUP" -eq 1 ]; then
  say '  バックアップ（直前）  作成しません（--no-backup）。設定と番組の記録は、削除したあとで復元できなくなります'
else
  say '  バックアップ（直前）  設定と番組の記録のバックアップを1本作成します（録画した番組は復元できません）'
fi
say ''
say '所要の目安：停止と起動に1分ほど、バックアップに数十秒、ファイルの削除に数秒から数分かかります（ネットワーク上の保存先に数千本あるときは長くなります）。'
step_done

if [ "$DRY_RUN" -eq 1 ]; then
  FINISHED=1
  say ''
  say '--dry-runのため、ここで終了します。何も変更していません。'
  exit 0
fi

# --- 2. 確認 ---------------------------------------------------------------

step '確認'
say 'この操作は取り消しできません。録画した番組と番組の記録をすべて削除し、画面・変換・全録を停止します。'
say '初期設定ウィザードで全録を開始するまで、録画は行われません。'
if [ "$YES_DELETE" -eq 1 ]; then
  [ -n "$HOST_ARG" ] || die '--yes-delete-all-recordingsには、このマシンの名前を --hostで一緒に指定してください。何も変更していません。'
  host_matches "$HOST_ARG" "$HOST_NAME" || die "--host（$HOST_ARG）が、このマシンの名前（$HOST_NAME）と一致しません。何も変更していません。"
  if [ "$KEPT_COUNT" -gt 0 ] && [ "$DELETE_KEPT" -eq 0 ]; then
    die "残した番組が${KEPT_COUNT}件あります。削除してよいときは --delete-kept-programsも指定してください。何も変更していません。"
  fi
  say '--yes-delete-all-recordingsと --hostを確認しました。'
else
  say "続けるには、このマシンの名前をそのまま入力してください：$HOST_NAME"
  printf '> '
  answer=''
  read -r answer || answer=''
  if ! host_matches "$answer" "$HOST_NAME"; then
    say ''
    say '入力がこのマシンの名前と一致しませんでした。何も変更せずに終了します。'
    say '端末から実行していないときは、--yes-delete-all-recordingsと --hostを指定してください。'
    exit 1
  fi
fi
step_done

# --- 3. 画面と変換を止める ------------------------------------------------

ACTIVE=$(compose config --services)
has_service() { printf '%s\n' "$ACTIVE" | grep -qx "$1"; }
if has_service mirakc-b; then MIRAKC_SERVICES='mirakc-a mirakc-b'; fi

step '画面と変換の停止'
say '画面（web）と変換・突き合わせ（worker）を停止します。'
STOPPED=1
compose stop web worker
say '画面と変換を停止しました。'
step_done

# --- 4. 全録・予約・視聴を止める ------------------------------------------

step '全録と予約・視聴の停止'
# shellcheck disable=SC2086
compose_all stop $MIRAKC_SERVICES
say '全録を停止しました。初期設定ウィザードで全録を開始するまで、録画は行われません。'
step_done

# --- 5. バックアップ ------------------------------------------------------

step '直前のバックアップ'
if [ "$NO_BACKUP" -eq 1 ]; then
  say '--no-backupが指定されているため、バックアップを作成しません。'
else
  mirune_admin backup now --label before-reset ||
    die 'バックアップの作成に失敗しました。まだ何も削除していません。原因（バックアップの保存先の空き容量と書き込み）を確認するか、バックアップなしで進めるなら --no-backupを指定して、もう一度実行してください。'
fi
step_done

# --- 6. ファイルの削除 ----------------------------------------------------

step '録画と記録のファイルの削除'
IRREVERSIBLE=1
PURGE_FILES_ARG=''
[ "$PURGE_BACKUPS" -eq 0 ] || PURGE_FILES_ARG='--purge-backups'
rc=0
# shellcheck disable=SC2086
mirune_reset files --yes-delete-all-recordings $PURGE_FILES_ARG || rc=$?
case "$rc" in
  0) ;;
  4) warn '削除せずに残したファイルがあります（上の一覧）。Miruneが作成したファイルの名前の形に合わないものは、削除していません。必要なら手動で整理してください。' ;;
  *) die "ファイルの削除が完了しませんでした（終了コード$rc）。" ;;
esac
step_done

# --- 7. DBを初期の状態へ ------------------------------------------------

step '設定と番組の記録を初期の状態へ'
mirune_reset db --yes-delete-all-recordings || die 'DBを初期化できませんでした。'
step_done

# --- 8. Redisを空にする ---------------------------------------------------

step 'キューの消去'
mirune_reset redis --yes-delete-all-recordings || die 'キューを空にできませんでした。'
step_done

# --- 9. 起こす ------------------------------------------------------------
# 作り直さない（start）。コンテナがまだないものだけ、名前を指して作る（引数なしのup -dは使わない）

# $1=呼び出しの関数（composeかcompose_all） $2...=サービス
start_services() {
  _runner=$1
  shift
  _have=''
  _missing=''
  for _s in "$@"; do
    if [ -n "$($_runner ps -aq "$_s" 2>/dev/null || true)" ]; then _have="$_have $_s"; else _missing="$_missing $_s"; fi
  done
  # shellcheck disable=SC2086
  [ -z "$_have" ] || $_runner start $_have
  # shellcheck disable=SC2086
  [ -z "$_missing" ] || $_runner up -d --no-deps $_missing
}

step '画面・変換・全録の起動'
start_services compose web worker
# shellcheck disable=SC2086
start_services compose_all $MIRAKC_SERVICES
say '起動しました。全録は、初期設定ウィザードで設定が反映されるまで待機します。'
step_done

# --- 10. 確かめる ---------------------------------------------------------

step '初期の状態の確認'
rc=0
mirune_reset verify --expect-users "$USERS_BEFORE" || rc=$?
case "$rc" in
  0) ;;
  4) warn '初期の状態になっていない点があります（上の ×）。' ;;
  *) warn "初期の状態を確認できませんでした（終了コード$rc）。" ;;
esac

# 画面が応えるか（起動を待つ）
waited=0
web_ok=0
while :; do
  if curl -fsS --max-time 5 "$WEB_URL/api/health" >/dev/null 2>&1 </dev/null; then
    web_ok=1
    break
  fi
  [ "$waited" -lt "$WEB_WAIT" ] || break
  sleep 3
  waited=$((waited + 3))
done
if [ "$web_ok" -eq 1 ]; then
  say '画面（web）が応答しています。'
else
  warn "画面（web）が応答しません（$WEB_URL/api/health）。docker compose logs webを確認してください。"
fi

# 全録は設定がないので待機する（healthcheckはunhealthyのままで正常）
A_CID=$(compose_all ps -aq mirakc-a 2>/dev/null | head -n 1 || true)
if [ -n "$A_CID" ] && [ "$(docker inspect --format '{{.State.Running}}' "$A_CID" 2>/dev/null </dev/null || true)" = 'true' ]; then
  if compose_all logs --tail 20 mirakc-a 2>/dev/null | grep -q '設定を待っている'; then
    say '全録のコンテナは、設定の反映待ちです（初期設定ウィザードで全録を開始すると録画が始まります）。'
  else
    say '全録のコンテナは動作しています（ログに「設定を待っている」はまだ表示されていません。docker compose --profile '"'*'"' logs --tail 20 mirakc-aで確認できます）。'
  fi
else
  warn '全録のコンテナが動作していません。docker compose --profile '"'*'"' psで確認してください。'
fi
W_CID=$(compose ps -aq worker 2>/dev/null | head -n 1 || true)
if [ -n "$W_CID" ] && [ "$(docker inspect --format '{{.State.Running}}' "$W_CID" 2>/dev/null </dev/null || true)" = 'true' ]; then
  say 'workerが動作しています。'
else
  warn 'workerが動作していません。docker compose psで確認してください。'
fi

# 置き場の空き（前 → 後）
RING_FREE_AFTER=$(free_kb "$RING_DIR")
ARCHIVE_FREE_AFTER=$(free_kb "$ARCHIVE_DIR")
if [ -n "$RING_FREE_BEFORE" ] && [ -n "$RING_FREE_AFTER" ]; then
  say "空き容量（全録の録画先）：$(fmt_kb "$RING_FREE_BEFORE") → $(fmt_kb "$RING_FREE_AFTER")"
fi
if [ -n "$ARCHIVE_FREE_BEFORE" ] && [ -n "$ARCHIVE_FREE_AFTER" ]; then
  say "空き容量（変換済みの番組の保存先）：$(fmt_kb "$ARCHIVE_FREE_BEFORE") → $(fmt_kb "$ARCHIVE_FREE_AFTER")"
fi
step_done

# --- 11. 案内 -------------------------------------------------------------

FINISHED=1
say ''
if [ "$WARNINGS" -gt 0 ]; then
  say "初期化は完了しましたが、確認が必要な点が${WARNINGS}件あります（上の「警告」を確認してください）。"
else
  say '初期化が完了しました。'
fi
say ''
say '次の手順：'
if DNS=$(tailscale_dnsname); then
  say "  1. ブラウザで https://$DNS/ を開きます。"
else
  say '  1. ブラウザでMiruneの画面を開きます（LANなら http://<このマシンのアドレス>:8730/ 。ポートを変更しているときは、そのポート）。'
fi
say '  2. 初期設定ウィザードが表示されます（開いた人が誰でも進められます）。ウィザードで全録を開始します。'
say '  3. 全録を開始した日時を控えてください。確認の集計は、その日時から数えます。'
say '       docker compose run --rm --no-deps -T admin admin report recording --from <全録を開始した日時>'
[ "$WARNINGS" -eq 0 ] || exit 2
exit 0
