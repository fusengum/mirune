#!/bin/sh
# Miruneの更新コマンド。録画サーバー（VMのホスト）で、rootかdockerグループの利用者が実行する。
#   cd deploy && ./update/update.sh [--compose-file compose.yml:compose.local.yml:compose.nvidia.yml]
#   重ねるcomposeファイルは、省略すると deploy/.env のCOMPOSE_FILE（インストーラーが書く）を使う。
#
# workerを入れ替えるとき（イメージか定義が変わるとき）は、先に変換とCMの解析の受け付けを止め（管理コマンドconvert drain）、
# 変換中の番組が終わるのを待ってから入れ替え、入れ替えたあとで再開する（convert resume）。途中で入れ替えると、
# 変換は最初からやり直しになるため。CMの解析（ロゴの解析・確かめ、番組ごとのCMの位置の検出）は待たない。workerが止まるときに
# 止まって待ちに戻り、新しいworkerが最初からやり直す（docs/design/cm-detection.md §4.7）。
# 待たずに入れ替えるときは --no-wait-convert、待つ上限は --convert-timeout分（既定60）。
#
# 本体（web、worker、db-migrate、mirakc-b、postgres、redis）だけをbuildして作り直す。
# 全録（mirakc-a）は、イメージの中身・composeの定義・deploy/mirakc/ のどれかに変更があるときだけ、
# --include-recordingの指定か、対話の確認（yesの入力）があって初めて作り直す。
# 設計は docs/design/skeleton.md §2.5、手順は docs/runbook/install.md。
#
# 全録をチューナー別のmirakcの形（全録用のチューナーごとにmirakcを分け、設定を変えても変えたチューナーの局だけが途切れる。
# docs/design/timeshift-hot-change.md §4.10）に移すのも、このコマンドで行う。--migrate-timeshiftか、全録を作り直すときの
# 確認でyesと答えたときだけ移す。移すときは、作り直しの1回で全局が途切れる（移すための途切れは、それ以上はない）。
#
# 画面からの更新とself-update.shのための追加（docs/design/release-update.md §6.2）：
#   UPDATE_PROGRESS_FD  進み具合を1行のJSONで書くファイル記述子（step・step_done・警告・終了のたび）
#   --plan              何もbuildせず、何も置き換えずに、見込みをJSONで標準出力に出す（ほかの表示は標準エラー）
#   BUILDX_CONFIG       更新の全体で deploy/.update-state/buildx に向ける（~/.docker/buildx の所有者に左右されない）
#   previous-release    更新の前の状態（バージョン、ソースの位置、イメージのタグとID、バックアップ、マイグレーションの数）
#                       を .update-state/previous-release.new に記録し、成功したら previous-release にする
# 全録の確認は、標準入力が端末でない（画面からの更新はstdinが/dev/null）ときは読めずに「再作成しない」になる。
#
# 元のバージョンへの復元（docs/design/release-update.md §8.2）：
#   --rollback --record <記録>  self-update.sh --rollback が、ソースを記録の位置に戻したあとで実行する。
#                       記録のイメージのIDにcomposeのタグを付け直し、buildせずに本体を再作成する。
#                       --restore-database のときは、web・workerを停止して、記録のバックアップからデータベースを戻す。
#                       全録（mirakc-a）には触れない（イメージのタグも戻さず、再作成も設定の反映もしない）。
#                       予約・視聴用（mirakc-b）は、更新と同じく、予約録画中なら置き換えを次に回す。

set -eu

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"

DEPLOY_DIR=${DEPLOY_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}
STATE_DIR=${UPDATE_STATE_DIR:-$DEPLOY_DIR/.update-state}
REPO_DIR=$(cd "$DEPLOY_DIR/.." && pwd)
MIRAKC_IMAGE_DIR=${UPDATE_MIRAKC_IMAGE_DIR:-$DEPLOY_DIR/mirakc}
# 全録の状態ディレクトリ（ホスト側）。空なら、動いているコンテナのマウントから調べる。作り直す前の印を置く場所
MIRAKC_A_STATE_DIR=${UPDATE_MIRAKC_STATE_DIR:-}
# buildのたびにBuildKitがprovenanceのattestationを付け、イメージの束のdigestが変わるのを避ける
# （判定はイメージの中身の指紋で行うので、なくても動く。念のための併用）
BUILDX_NO_DEFAULT_ATTESTATIONS=1
export BUILDX_NO_DEFAULT_ATTESTATIONS
# 全録を作り直したあと、録画が戻るのを待つ秒数
RECOVER_WAIT=${UPDATE_RECOVER_WAIT:-150}
# workerを入れ替える前に、変換中の番組が終わるのを待つ上限（分）
CONVERT_TIMEOUT=${UPDATE_CONVERT_TIMEOUT:-60}
# 変換とCMの解析の受け付けを止める合図の期限（分。packages/shared のCONVERT_DRAIN_TTL_SECONDSと同じ）。表示にだけ使う
CONVERT_DRAIN_MINUTES=20

INCLUDE_RECORDING=0
MIGRATE_REQUESTED=0
WAIT_CONVERT=1
CHECK_ONLY=0
PLAN_ONLY=0
BASELINE_ONLY=0
DB_BACKUP=1
# 元のバージョンへの復元（--rollback）。記録のファイルと、データベースを戻すか
ROLLBACK=0
ROLLBACK_RECORD=''
RESTORE_DB=0
KEEP_IMAGES=0
CACHE_FLAG=--max-used-space
REBUILD=0
# 更新のあとに片づける、古いイメージとビルドの作り置き（docs/design/installer.md §5.1）。
# Composeのプロジェクト名（compose.ymlのname）と、ビルドの作り置きの大きさの上限（例10GB）。
# 上限は、作る前に求める空き（NEED_KB、20 GB）より十分小さくする。大きいと、100 GB前後のディスクでは
# イメージと作り置きだけで空きが20 GBを切り、更新を開始できなくなる。
# UPDATE_CACHE_KEEP（例30d）を書いたときは、それより古い作り置きも消す
PROJECT_NAME=${COMPOSE_PROJECT_NAME:-mirune}
CACHE_MAX=${UPDATE_CACHE_MAX:-10GB}
CACHE_KEEP=${UPDATE_CACHE_KEEP:-}
# イメージを作る前に求める、Dockerの保存場所の空き（KB。インストーラーの前提と同じ20 GB）
NEED_KB=20971520
# この実行でイメージを作り始めたか（中止したときに、ビルドの作り置きを片づけるため）
BUILD_RAN=0

usage() {
  cat <<'USAGE'
使用方法：./update/update.sh [オプション]

  本体（web、worker、db-migrate、mirakc-bなど）のみをbuildして再作成します。
  全録（mirakc-a）は、変更があるときのみ、確認を取ったうえで再作成します。

オプション：
  -f, --compose-file一覧  COMPOSE_FILEと同じ形式（例compose.yml:compose.local.yml:compose.nvidia.yml）。
                           省略時は環境変数COMPOSE_FILE、deploy/.env のCOMPOSE_FILE（インストーラーが書く）、compose.ymlの順
  --include-recording      全録に変更があれば、確認なしで再作成します（録画が中断します）
  --migrate-timeshift      全録を、チューナーごとの形に移します。全録を再作成するため、すべての局の
                           録画が1回中断します。移したあとは、設定を変更しても、変更したチューナーの局のみが中断します
  --no-wait-convert        workerを置き換えるとき、変換中の番組の完了を待機しません（最初からやり直しになります）
  --convert-timeout分     変換中の番組の完了を待機する上限（既定60分）。変換の残りの目安が長ければ、その分のみ延長します。
                           超えたらworkerを置き換えずに中止します。
                           CMの解析は待機せずに中断し、更新のあとで最初からやり直します
  --no-db-backup           マイグレーションの前に取るデータベースのバックアップを省きます
  --keep-images            更新のあとの、使用していない古いイメージとビルドキャッシュの整理を行いません（ビルドキャッシュは、合計が10GB（UPDATE_CACHE_MAX）を超えた分のみ、古い順に削除します）
  --rebuild                作成するときの入力が変わっていないイメージも、再作成します（通常はスキップします）
  --check                  buildと変更の判定までを行い、何も再作成しません
  --plan                   buildも再作成もせずに、見込み（全録の再作成の要否、作成するイメージ、変換中の番組など）を
                           JSONで出力します
  --baseline               現在のmirakc-aのイメージの中身と deploy/mirakc/ の内容を、変更の判定の基準として記録して終了します
  --rollback --record記録  元のバージョンに復元します（通常は ./update/self-update.sh --rollback が実行します）。
                           記録のイメージに切り替えて本体のみを再作成し、全録（mirakc-a）には触れません
  --restore-database       --rollbackで、記録のバックアップからデータベースを復元します
  -h, --help               この説明を表示します

終了コード：0=完了、1=失敗（途中で中止）、2=完了したが確認が必要な点がある
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    -f | --compose-file)
      [ "$#" -ge 2 ] || { echo 'エラー：--compose-fileには値が必要です。' >&2; exit 1; }
      COMPOSE_FILE=$2
      export COMPOSE_FILE
      shift 2
      ;;
    --include-recording) INCLUDE_RECORDING=1; shift ;;
    --migrate-timeshift) MIGRATE_REQUESTED=1; shift ;;
    --no-wait-convert) WAIT_CONVERT=0; shift ;;
    --convert-timeout)
      [ "$#" -ge 2 ] || { echo 'エラー：--convert-timeoutには分の値が必要です。' >&2; exit 1; }
      CONVERT_TIMEOUT=$2
      shift 2
      ;;
    --no-db-backup) DB_BACKUP=0; shift ;;
    --keep-images) KEEP_IMAGES=1; shift ;;
    --rebuild) REBUILD=1; shift ;;
    --check) CHECK_ONLY=1; shift ;;
    --plan) PLAN_ONLY=1; shift ;;
    --baseline) BASELINE_ONLY=1; shift ;;
    --rollback) ROLLBACK=1; shift ;;
    --record)
      [ "$#" -ge 2 ] || { echo 'エラー：--recordには記録のファイルが必要です。' >&2; exit 1; }
      ROLLBACK_RECORD=$2
      shift 2
      ;;
    --restore-database) RESTORE_DB=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) echo "エラー：知らないオプションです：$1" >&2; usage >&2; exit 1 ;;
  esac
done

if [ "$PLAN_ONLY" -eq 1 ] && { [ "$CHECK_ONLY" -eq 1 ] || [ "$BASELINE_ONLY" -eq 1 ]; }; then
  echo 'エラー：--planは、--check・--baselineと同時に指定できません。' >&2
  exit 1
fi
if [ "$ROLLBACK" -eq 1 ]; then
  if [ "$PLAN_ONLY" -eq 1 ] || [ "$CHECK_ONLY" -eq 1 ] || [ "$BASELINE_ONLY" -eq 1 ] || [ "$INCLUDE_RECORDING" -eq 1 ] ||
    [ "$MIGRATE_REQUESTED" -eq 1 ]; then
    echo 'エラー：--rollbackは、--plan・--check・--baseline・--include-recording・--migrate-timeshiftと同時に指定できません（復元では全録に触れません）。' >&2
    exit 1
  fi
  [ -n "$ROLLBACK_RECORD" ] && [ -f "$ROLLBACK_RECORD" ] || { echo "エラー：復元の記録がありません：${ROLLBACK_RECORD:-（--recordの指定なし）}" >&2; exit 1; }
elif [ -n "$ROLLBACK_RECORD" ] || [ "$RESTORE_DB" -eq 1 ]; then
  echo 'エラー：--record・--restore-databaseは、--rollbackと同時に指定してください。' >&2
  exit 1
fi
# 見込みのJSONのみを標準出力に出す（ほかの表示は標準エラーへ）
if [ "$PLAN_ONLY" -eq 1 ]; then exec 8>&1 1>&2; fi
# 実際に置き換える実行（--check・--plan・--baselineでない）か
APPLY=1
if [ "$CHECK_ONLY" -eq 1 ] || [ "$PLAN_ONLY" -eq 1 ] || [ "$BASELINE_ONLY" -eq 1 ]; then APPLY=0; fi

# buildの設定の置き場。~/.docker/buildxがsudoでrootの所有になっていても、一般の利用者のbuildが失敗しない
BUILDX_CONFIG=${BUILDX_CONFIG:-$STATE_DIR/buildx}
export BUILDX_CONFIG

case "$CONVERT_TIMEOUT" in
  '' | *[!0-9]* | 0) echo "エラー：変換を待機する上限（分）は1以上の整数にしてください：$CONVERT_TIMEOUT" >&2; exit 1 ;;
esac

case "$CACHE_MAX" in
  [0-9]*[0-9][KMGT]B | [0-9]*[0-9][KMGT]iB) ;;
  *) echo "エラー：ビルドキャッシュの上限（UPDATE_CACHE_MAX）は、10GBや500MBの形にしてください：$CACHE_MAX" >&2; exit 1 ;;
esac

case "$CACHE_KEEP" in
  '' | [0-9]*[hmd]) ;;
  *) echo "エラー：ビルドキャッシュを残す期間（UPDATE_CACHE_KEEP）は、720hや30dの形にしてください：$CACHE_KEEP" >&2; exit 1 ;;
esac

# --- 進み具合の表示 -------------------------------------------------------

CURRENT='（開始前）'
CURRENT_KEY=start
DONE=''
FINISHED=0
A_RECREATED=0
# 全録（mirakc-a）の変更が見つかったか（再作成しなければ、画面に「全録の更新が残っています。」を出す）
A_CHANGES_FOUND=0
TMP_FILES=''
# 変換とCMの解析の受け付けを止める合図を置いていて、まだ外していないか（失敗・中断でも外す）
DRAIN_PLACED=0
# 変換の完了の待機の管理コマンド（バックグラウンド）のpid。動いていなければ空
DRAIN_PID=''
# 更新の最中の印（running）を、この実行が置いたか（置いていなければ消さない。ほかの更新の印を消さないため）
RUNNING_PLACED=0
# コンテナ（データベースとキューを含む）に触れ始めたか。self-update.shは、触れる前の失敗ならソースを元に戻す
CHANGED=0

# 進み具合のJSONの書き先（数字のファイル記述子のみ受け付ける）
PROGRESS_FD=${UPDATE_PROGRESS_FD-}
case "$PROGRESS_FD" in
  '' | *[!0-9]*) PROGRESS_FD='' ;;
esac

# $1=状態（running・done・warning） $2=表示の文。進み具合を1行のJSONで書く
progress() {
  [ -n "$PROGRESS_FD" ] || return 0
  _pj=$(printf '{"step":"%s","state":"%s","label":%s}' "$CURRENT_KEY" "$1" "$(json_string "$2")")
  { printf '%s\n' "$_pj" >&"$PROGRESS_FD"; } 2>/dev/null || true
}

# $1=固定の鍵（prereq・buildなど。docs/design/release-update.md §6.2） $2=表示の文
step() {
  CURRENT_KEY=$1
  CURRENT=$2
  say ''
  say "== $2"
  progress running "$2"
}

step_done() {
  DONE="$DONE  ・$CURRENT
"
  progress done "$CURRENT"
}

# lib.shのwarnに、進み具合の出力を加える
warn() {
  printf '警告：%s\n' "$*"
  WARNINGS=$((WARNINGS + 1))
  progress warning "$*"
}

die() {
  printf 'エラー：%s\n' "$*" >&2
  exit 1
}

# 終わりの進み具合。self-update.shの子として動くときは、self-update.shが終わりを書く
progress_end() {
  [ -n "$PROGRESS_FD" ] && [ "${MIRUNE_UPDATE_PARENT-}" != self-update ] || return 0
  case "$1" in
    0) _ps=done ;;
    2) _ps=warning ;;
    *) _ps=failed ;;
  esac
  { printf '{"step":"end","state":"%s","code":%s,"lastStep":"%s"}\n' "$_ps" "$1" "$CURRENT_KEY" >&"$PROGRESS_FD"; } 2>/dev/null || true
}

# 終わりの結果を .update-state/last-result に残す（self-update.shが、失敗した場所でソースを戻すかを判定する）。
# changed=0は、コンテナに触れる前（build、全録の変更の判定まで。復元ではイメージのタグの付け替えの前）に終わったこと。
# $1=終了コード $2=書く先（省略時は last-result。復元は last-rollback-result）
write_last_result() {
  mkdir -p "$STATE_DIR" 2>/dev/null || return 0
  _pending=0
  [ "$A_CHANGES_FOUND" -eq 0 ] || [ "$A_RECREATED" -eq 1 ] || _pending=1
  printf 'code=%s\nstep=%s\nchanged=%s\nrecording_recreated=%s\nrecording_pending=%s\n' "$1" "$CURRENT_KEY" "$CHANGED" \
    "$A_RECREATED" "$_pending" >"${2:-$STATE_DIR/last-result}" 2>/dev/null || true
}

# rootで実行したとき（画面からの更新）、.update-stateと、今のリリースのソース（.install-state/release-filesのパスと、
# そこまでのディレクトリ）の所有者をdeploy/の所有者に戻す。次に端末から一般の利用者で実行する更新が、記録やbuildの設定を
# 書けなくならないように、またソースを展開できなくならないように（rootの持ち物のディレクトリの中は置き換えられない）
restore_state_owner() {
  [ "$(id -u 2>/dev/null || echo 0)" = 0 ] || return 0
  _owner=$(dir_owner "$DEPLOY_DIR")
  case "$_owner" in '' | 0:* | :*) return 0 ;; esac
  [ ! -d "$STATE_DIR" ] || chown -R "$_owner" "$STATE_DIR" 2>/dev/null || true
  chown_listed_paths "$_owner" "$REPO_DIR" "${INSTALL_STATE_DIR:-$DEPLOY_DIR/.install-state}/release-files"
}

on_exit() {
  rc=$?
  # shellcheck disable=SC2086
  [ -z "$TMP_FILES" ] || rm -f $TMP_FILES
  if [ "$RUNNING_PLACED" -eq 1 ]; then rm -f "$STATE_DIR/running"; fi
  # 待機の管理コマンドが動いていれば停止する（中断のとき。バックグラウンドの管理コマンドはCtrl-Cを受け取らない）
  if [ -n "$DRAIN_PID" ]; then
    docker rm -f "$DRAIN_NAME" >/dev/null 2>&1 </dev/null || true
    kill "$DRAIN_PID" 2>/dev/null || true
    DRAIN_PID=''
  fi
  # 失敗や中断（Ctrl-C）でも、変換とCMの解析の受け付けを止めたままにしない（外せなくても、合図は期限で自動で外れる）
  if [ "$DRAIN_PLACED" -eq 1 ]; then
    DRAIN_PLACED=0
    say ''
    say '変換とCMの解析の受け付けを再開します。'
    mirune_admin convert resume || say "再開できませんでした。${CONVERT_DRAIN_MINUTES}分以内に自動で再開されます（手動で再開するならconvert resume）。"
  fi
  # イメージを作り始めてから中止したときも、ビルドの作り置きを上限まで減らす（整理は最後の段のみで行うため、
  # 中止を重ねると作り置きが増え続け、空きが足りなくなる）
  if [ "$rc" -ne 0 ] && [ "$BUILD_RAN" -eq 1 ] && [ "$KEEP_IMAGES" -eq 0 ]; then prune_cache_quiet || true; fi
  if [ "$rc" -ne 0 ] && [ "$FINISHED" -eq 0 ]; then
    say ''
    if [ "$ROLLBACK" -eq 1 ]; then
      say "元のバージョンへの復元を途中で中止しました（終了コード$rc）。"
    else
      say "更新を途中で中止しました（終了コード$rc）。"
    fi
    say '完了した手順：'
    if [ -n "$DONE" ]; then printf '%s' "$DONE"; else say '  （なし）'; fi
    say "中止した手順：$CURRENT"
    if [ "$A_RECREATED" -eq 1 ]; then
      say '全録（mirakc-a）は、この更新の中で再作成済みです。録画の状態を確認してください。'
    else
      say '全録（mirakc-a）は、この更新では再作成していません。'
    fi
    say '原因を修正してから、もう一度実行してください（完了した手順は、変更がなければ何も実行しません）。'
  fi
  # 復元の結果は別のファイルに書く（失敗した更新の結果（last-result）を上書きしない）。self-update.shが、
  # コンテナに触れる前に復元が失敗したか（changed=0）を読み、ソースを今のバージョンに戻す
  if [ "$APPLY" -eq 1 ] && [ "$ROLLBACK" -eq 1 ]; then write_last_result "$rc" "$STATE_DIR/last-rollback-result"; fi
  if [ "$APPLY" -eq 1 ] && [ "$ROLLBACK" -eq 0 ]; then
    write_last_result "$rc"
    # コンテナに触れたあとで失敗した更新は、画面から元のバージョンに復元できるよう、記録の要約をデータベースに書く
    if [ "$rc" -ne 0 ] && [ "$rc" -ne 2 ] && [ "$CHANGED" -eq 1 ]; then publish_rollback_state "$PREV_RELEASE_NEW"; fi
  fi
  if [ "$APPLY" -eq 1 ]; then restore_state_owner; fi
  progress_end "$rc"
}
trap on_exit EXIT
trap 'exit 130' INT TERM HUP

# --- dockerの呼び出し -----------------------------------------------------
# stdinをdockerに渡さない（確認の入力を読み取られないように）

compose() { docker compose "$@" </dev/null; }
# 全録（プロファイルrecording）も対象にする
compose_all() { docker compose --profile '*' "$@" </dev/null; }

# 動いているmirakcのイメージが新しい受信の方法に対応していないため、設定を作らなかったときの管理コマンドの終了コード（apps/worker/src/cli/commands.tsのEXIT_IMAGE_OUTDATED）
EXIT_IMAGE_OUTDATED=6
# 管理コマンド（mirune admin ...）。workerと同じイメージのadminコンテナで、redisとDBにつなぐ
mirune_admin() { compose run --rm --no-deps -T admin admin "$@"; }
# 標準入力を渡す管理コマンド（timeshift check）。呼び出し側のパイプの入力が、そのまま管理コマンドに届く
mirune_admin_stdin() { docker compose run --rm --no-deps -T admin admin "$@"; }

short_id() { printf '%.12s' "$1"; }

# --- 変換の完了の待機（drain --wait）と、画面の「待機せずに続行する」（docs/design/release-update.md §7.3） ---
# 待機の管理コマンドのコンテナの名前（待機をやめるときに、この名前で停止する。古いイメージの管理コマンドでも同じ方法で止まる）
DRAIN_NAME=mirune-convert-wait
# 画面からの更新の実行役（update-run.sh）が、管理者の依頼を受けて置く印
SKIP_FILE=$STATE_DIR/skip-convert-wait
# 待機の間に、変換中の番組の数と残りの目安を進み具合に書く間隔（秒）
WAIT_INFO_EVERY=${UPDATE_WAIT_INFO_EVERY:-30}
# 待機をやめたときのdrain_waitの終了コード（管理コマンドの終了コードと重ならない値）
EXIT_DRAIN_SKIPPED=90

# 待機の間の状況（管理コマンドupdate info）を、進み具合の1行にする。画面が「残り約25分」を表示する。読めなければnull
convert_wait_progress() {
  [ -n "$PROGRESS_FD" ] || return 0
  _wi=$(mirune_admin update info --json 2>/dev/null | tail -n 1 || true)
  _wa=$(printf '%s' "$_wi" | sed -n 's/.*"convert":{"active":\([0-9]*\),.*/\1/p')
  _we=$(printf '%s' "$_wi" | sed -n 's/.*"convert":{[^}]*"etaSec":\([0-9]*\)[.0-9]*[,}].*/\1/p')
  [ -n "$_wa" ] || return 0
  { printf '{"step":"convert-wait","state":"waiting","active":%s,"etaSec":%s}\n' "$_wa" "${_we:-null}" >&"$PROGRESS_FD"; } 2>/dev/null || true
}

# 変換中の番組が完了するまで待機する（管理コマンドdrain --wait）。待機の間に印（SKIP_FILE）が置かれたら、管理コマンドの
# コンテナを停止して、EXIT_DRAIN_SKIPPEDで返す。それ以外は管理コマンドの終了コードを返す
drain_wait() {
  rm -f "$SKIP_FILE"
  docker rm -f "$DRAIN_NAME" >/dev/null 2>&1 </dev/null || true
  compose run --name "$DRAIN_NAME" --rm --no-deps -T admin admin convert drain --wait --timeout "$CONVERT_TIMEOUT" &
  DRAIN_PID=$!
  _wn=0
  _skipped=0
  while kill -0 "$DRAIN_PID" 2>/dev/null; do
    if [ -f "$SKIP_FILE" ]; then
      _skipped=1
      docker rm -f "$DRAIN_NAME" >/dev/null 2>&1 </dev/null || true
      break
    fi
    [ $((_wn % WAIT_INFO_EVERY)) -ne 0 ] || convert_wait_progress
    _wn=$((_wn + 1))
    sleep 1
  done
  _drc=0
  wait "$DRAIN_PID" || _drc=$?
  DRAIN_PID=''
  rm -f "$SKIP_FILE"
  # 停止と同時に完了していたときは、完了として扱う
  if [ "$_skipped" -eq 1 ] && [ "$_drc" -ne 0 ]; then return "$EXIT_DRAIN_SKIPPED"; fi
  return "$_drc"
}

# 動かすサービス（compose config --services。本体の更新の前に読む）
ACTIVE=''
has_service() { printf '%s\n' "$ACTIVE" | grep -qx "$1"; }

find_a_container() {
  compose_all ps -aq mirakc-a 2>/dev/null | head -n 1 || true
}

# 全録の録画器の一覧（/api/timeshift）。チューナー別のmirakcの形（コンテナの状態ディレクトリにlayout.tsvがある）なら、チューナー別のmirakcごとの
# ポートに問い合わせてまとめる（チューナー別のmirakcが1つでも応えなければ空。ポートはホストに出していないので、コンテナの中から）。
# 1プロセスの形なら40772のみ。$1=コンテナID
timeshift_body() {
  cid=$1
  layout=$(docker exec "$cid" cat /var/lib/mirakc/layout.tsv 2>/dev/null </dev/null || true)
  if [ -z "$layout" ]; then
    docker exec "$cid" curl -fsS --max-time 5 http://127.0.0.1:40772/api/timeshift 2>/dev/null </dev/null || true
    return 0
  fi
  set --
  for shard_port in $(printf '%s\n' "$layout" | awk -F '\t' '$2 ~ /^[0-9]+$/ { print $2 }'); do
    one=$(docker exec "$cid" curl -fsS --max-time 5 "http://127.0.0.1:$shard_port/api/timeshift" 2>/dev/null </dev/null) || return 0
    set -- "$@" "$one"
  done
  merge_json_arrays "$@"
}

# 全録を作り直す前に、「更新のコマンドで作り直す」印を全録の状態ディレクトリに置く。作り直しで録画が途切れたとき、
# 利用者の操作が原因だとあとから分かるようにするため（録りこぼしの確認`report recording`が読む）。
# 置けなくても更新は続ける（その切れ目が「原因不明」に数えられるだけ）
place_update_mark() {
  mark_at=$(date +%s)
  mark_dir=$MIRAKC_A_STATE_DIR
  if [ -z "$mark_dir" ]; then
    mark_dir=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/var/lib/mirakc"}}{{.Source}}{{end}}{{end}}' "$A_CID" 2>/dev/null </dev/null || true)
  fi
  if [ -n "$mark_dir" ] && write_update_mark "$mark_dir" "$mark_at"; then
    say '録画が中断する原因が更新だと判別できるよう、印を配置しました。'
    return 0
  fi
  # ホストから書けないとき（rootの所有など）は、動いているコンテナの中から置く
  mark_name=$(update_mark_name "$mark_at")
  if update_mark_text "$mark_at" | docker exec -i "$A_CID" sh -c "cat > /var/lib/mirakc/.$mark_name.tmp && mv -f /var/lib/mirakc/.$mark_name.tmp /var/lib/mirakc/$mark_name" >/dev/null 2>&1; then
    say '録画が中断する原因が更新だと判別できるよう、印を配置しました。'
    return 0
  fi
  warn '更新の印を全録の状態ディレクトリに配置できませんでした。この更新による録画の中断は、録りこぼしの確認で「原因不明」に数えられます。'
}

# --- 古いイメージとビルドの作り置きの片づけ -----------------------------------
# 決まりは docs/design/installer.md §5.1。消すのはMiruneのイメージのうち、動いているコンテナも、composeのタグも、
# 1つ前のバージョンも使っていないものだけ。Mirune以外のイメージ・コンテナ・ボリュームには触れない

PREV_IMAGES_FILE=$STATE_DIR/previous-images
# 更新を始める前に動いていたMiruneのコンテナのイメージ（1つ前のバージョン。戻すときに使う）
IMAGES_BEFORE=''

# MiruneのComposeプロジェクトのコンテナ（止まっているものを含む）のイメージID。重複なしで、並べて出す
project_image_ids() {
  _c=$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT_NAME" 2>/dev/null </dev/null || true)
  [ -n "$_c" ] || return 0
  # shellcheck disable=SC2086 # コンテナIDは空白を含まない
  docker inspect --format '{{.Image}}' $_c 2>/dev/null </dev/null | sort -u || true
}

# 全部のコンテナが動いているか（db-migrate、admin、resetは作業用で、動いていなくてよい）
all_services_running() {
  _svcs=$(printf '%s\n' "$ACTIVE" | grep -vxE 'db-migrate|admin|reset' || true)
  [ -z "${NEW_CID:-}" ] || _svcs="$_svcs
mirakc-a"
  for _s in $_svcs; do
    [ -n "$_s" ] || continue
    _c=$(compose_all ps -q "$_s" 2>/dev/null | head -n 1 || true)
    [ -n "$_c" ] || return 1
    [ "$(docker inspect --format '{{.State.Running}}' "$_c" 2>/dev/null </dev/null || true)" = true ] || return 1
  done
}

# 更新が成功したあとに、1つ前のバージョンのイメージの一覧を更新する。
# いま動いているイメージが更新の前と変わったときだけ、更新の前のものを「1つ前」にする（変更のない更新では動かさない）
record_previous_images() {
  _now=$(project_image_ids)
  [ -n "$IMAGES_BEFORE" ] && [ "$IMAGES_BEFORE" != "$_now" ] || return 0
  mkdir -p "$STATE_DIR" 2>/dev/null || return 0
  printf '%s\n' "$IMAGES_BEFORE" >"$PREV_IMAGES_FILE.tmp" 2>/dev/null && mv "$PREV_IMAGES_FILE.tmp" "$PREV_IMAGES_FILE" 2>/dev/null || true
}

# --- 更新の前の状態の記録（docs/design/release-update.md §6.1） ---------------------------
# previous-release.new に、この更新の前の状態を1行1項目で書く。self-update.shの子として動くときは、self-update.shが
# 先にversion・sourceを書いてあるので、続きを足す。成功したら previous-release に置き換える（復元は1つ前のみ）。
#   version=<更新の前のバージョン>  source=git:<コミット> か tar:<控えのファイル>（不明なら空）
#   image=<composeのタグ> <イメージのID>   container=<サービス> <イメージのID>
#   backup=<マイグレーションの前のバックアップの名前>  migrations_before=<数>  migrations_after=<数>
#   build_seconds=<イメージの作成に要した秒>  version_after=<更新のあとのバージョン>
#   backup_at=<バックアップの時刻（ISO 8601）>  rolled_back_at=<この記録で復元した時刻。復元の復元はしない>
#   self-update.shは、ほかに source_branch・target・release_files（成果物の木の前のファイルの一覧）を書く

PREV_RELEASE_FILE=$STATE_DIR/previous-release
PREV_RELEASE_NEW=$STATE_DIR/previous-release.new

# $1=鍵 $2=値。previous-release.new に1行足す（書けなくても更新は続ける）
prev_release_put() {
  [ -f "$PREV_RELEASE_NEW" ] || return 0
  printf '%s=%s\n' "$1" "$2" >>"$PREV_RELEASE_NEW" 2>/dev/null || true
}

# 更新の前の状態を書き始める。composeのタグが指すイメージのIDと、Miruneのコンテナのサービスごとのイメージ
prev_release_begin() {
  mkdir -p "$STATE_DIR" 2>/dev/null || return 0
  chmod 700 "$STATE_DIR" 2>/dev/null || true
  if [ "${MIRUNE_UPDATE_PARENT-}" != self-update ] || [ ! -f "$PREV_RELEASE_NEW" ]; then
    _pv=$(cat "${INSTALL_STATE_DIR:-$DEPLOY_DIR/.install-state}/version" 2>/dev/null | head -n 1 || true)
    { printf 'version=%s\nsource=\nstarted_at=%s\n' "$_pv" "$(date +%s)"; } >"$PREV_RELEASE_NEW" 2>/dev/null || return 0
  fi
  # 途中で停止した更新のやり直し（self-update.shが前の記録を残したとき）は、前の記録のイメージ（更新の前のもの）を残し、
  # 書き足さない。書き足すと、同じタグの行が2つになり、復元が前の実行で作ったイメージに戻してしまう
  if ! grep -q '^image=' "$PREV_RELEASE_NEW" 2>/dev/null; then
    for _t in $(compose_all config 2>/dev/null | sed -n 's/^[[:space:]]*image:[[:space:]]*//p' | sort -u || true); do
      _id=$(docker image inspect --format '{{.Id}}' "$_t" 2>/dev/null </dev/null || true)
      case "$_id" in sha256:*) prev_release_put image "$_t $_id" ;; esac
    done
    _c=$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT_NAME" 2>/dev/null </dev/null || true)
    if [ -n "$_c" ]; then
      # shellcheck disable=SC2086 # コンテナIDは空白を含まない
      docker inspect --format '{{ index .Config.Labels "com.docker.compose.service" }} {{.Image}}' $_c 2>/dev/null </dev/null |
        awk 'NF == 2 && $2 ~ /^sha256:/' | sort -u | while IFS= read -r _line; do prev_release_put container "$_line"; done
    fi
  fi
  # buildでcomposeのタグが新しいイメージへ移る前に、元のイメージに控えのタグを付ける（docs/design/release-update.md §8.3。前の控えのタグはここで移る）
  tag_record_images "$PREV_RELEASE_NEW"
}

# 控えのタグを、いま復元に使用する記録（失敗した更新の記録、なければ1つ前の更新の記録）のイメージに合わせる
sync_prev_tags() {
  if [ -f "$PREV_RELEASE_NEW" ]; then
    tag_record_images "$PREV_RELEASE_NEW"
  else
    tag_record_images "$PREV_RELEASE_FILE"
  fi
}

# 適用済みのマイグレーションの数（drizzleの記録の行数）。読めなければ空
applied_migrations() {
  has_service postgres || return 0
  _m=$(compose exec -T -e PGAPPNAME=mirune-update postgres psql -U mirune -d mirune -Atc \
    'select count(*) from drizzle.__drizzle_migrations' 2>/dev/null || true)
  case "$_m" in '' | *[!0-9]*) return 0 ;; esac
  printf '%s\n' "$_m"
}

# 成功した更新の終わりに「1つ前」を確定する。バージョンが変わらない更新（同じバージョンで全録のみを再作成するなど）では、
# 記録を動かさない（1つ前のバージョンの記録を残す）。バージョンが分からないときは、イメージが変わったかで決める
prev_release_commit() {
  [ -f "$PREV_RELEASE_NEW" ] || return 0
  _before_ver=$(sed -n 's/^version=//p' "$PREV_RELEASE_NEW" | head -n 1)
  _keep=0
  if [ -n "$_before_ver" ] && [ -n "${MIRUNE_APP_VERSION-}" ]; then
    [ "$_before_ver" != "$MIRUNE_APP_VERSION" ] || _keep=1
  elif [ "$IMAGES_BEFORE" = "$(project_image_ids)" ]; then
    _keep=1
  fi
  if [ "$_keep" -eq 1 ]; then
    rm -f "$PREV_RELEASE_NEW"
    return 0
  fi
  prev_release_put version_after "${MIRUNE_APP_VERSION-}"
  prev_release_put finished_at "$(date +%s)"
  mv -f "$PREV_RELEASE_NEW" "$PREV_RELEASE_FILE" 2>/dev/null || true
  publish_rollback_state "$PREV_RELEASE_FILE"
}

# $1=文字列。空ならnull、そうでなければJSONの文字列
json_string_or_null() {
  if [ -z "$1" ]; then printf 'null'; else json_string "$1"; fi
}

# 復元の記録の要約を、設定（settingsのrelease.rollback）に書く。webは .update-state を読めないので、画面の
# 「元のバージョンに復元する」はこれを読んで表示する（docs/design/release-update.md §7.5）。
# $1=記録のファイル。空か、復元に使用できない記録ならnullを書く。書けなくても更新は続ける
publish_rollback_state() {
  has_service postgres || return 0
  _rj=null
  if [ -n "${1-}" ] && record_restorable "$1"; then
    _rdb=false
    if record_needs_database "$1"; then _rdb=true; fi
    _rto=$(record_value "$1" version_after)
    [ -n "$_rto" ] || _rto=$(record_value "$1" target)
    _rfailed=false
    [ "$1" != "$PREV_RELEASE_NEW" ] || _rfailed=true
    _rj=$(printf '{"available":true,"version":%s,"toVersion":%s,"databaseRestore":%s,"backupAt":%s,"failedUpdate":%s,"recordedAt":"%s"}' \
      "$(json_string_or_null "$(record_value "$1" version)")" "$(json_string_or_null "$_rto")" "$_rdb" \
      "$(json_string_or_null "$(record_value "$1" backup_at)")" "$_rfailed" "$(date -u +%Y-%m-%dT%H:%M:%SZ)")
  fi
  printf '%s\n' "INSERT INTO settings (key, value) VALUES ('release.rollback', :'v'::jsonb)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();" |
    docker compose exec -T -e PGAPPNAME=mirune-update postgres psql -U mirune -d mirune -X -q -v ON_ERROR_STOP=1 \
      -v v="$_rj" >/dev/null 2>&1 || true
}

# ビルドの作り置きを、大きさの上限まで減らす。新しいDockerは--max-used-space、古いDockerは--keep-storage
prune_build_cache() {
  if docker builder prune --help 2>/dev/null </dev/null | grep -q -- '--max-used-space'; then
    CACHE_FLAG=--max-used-space
  else
    CACHE_FLAG=--keep-storage
  fi
  docker builder prune -f "$CACHE_FLAG" "$CACHE_MAX" >/dev/null 2>&1 </dev/null || return 1
  [ -z "$CACHE_KEEP" ] || docker builder prune -f --filter "until=$CACHE_KEEP" >/dev/null 2>&1 </dev/null
}

# ビルドの作り置きを片づける。~/.docker/buildxがsudoで作られてroot所有になっていても失敗しないよう、空の設定の置き場を使う。
# $1=all なら、使われていない作り置きをすべて消す（空きが足りないとき）。省略時は上限（CACHE_MAX）まで減らす
prune_cache_quiet() {
  _pq_dir=$(mktemp -d 2>/dev/null || true)
  _pq_ok=0
  if [ "${1-}" = all ]; then
    if [ -n "$_pq_dir" ]; then
      if BUILDX_CONFIG=$_pq_dir docker builder prune -af >/dev/null 2>&1 </dev/null; then _pq_ok=1; fi
    elif docker builder prune -af >/dev/null 2>&1 </dev/null; then
      _pq_ok=1
    fi
  elif [ -n "$_pq_dir" ]; then
    if BUILDX_CONFIG=$_pq_dir prune_build_cache; then _pq_ok=1; fi
  elif prune_build_cache; then
    _pq_ok=1
  fi
  [ -z "$_pq_dir" ] || rm -rf "$_pq_dir"
  [ "$_pq_ok" -eq 1 ]
}

# 何が場所を取っているかの1文（docker system dfから）。読めなければ空
space_breakdown() {
  _sb_img=$(docker_df_kb Images Size)
  _sb_bc=$(docker_df_kb 'Build Cache' Size)
  [ -n "$_sb_img" ] || [ -n "$_sb_bc" ] || return 0
  printf '内訳は、イメージが約%s、ビルドキャッシュが約%sで、それ以外は録画などほかのデータです。' \
    "$([ -n "$_sb_img" ] && format_kb "$_sb_img" || echo '（不明）')" \
    "$([ -n "$_sb_bc" ] && format_kb "$_sb_bc" || echo '（不明）')"
}

# イメージを作る前に、Dockerの保存場所の空きを確かめる。20 GBに足りなければ、名前のないMiruneのイメージと
# ビルドの作り置きを片づけて測り直す（まず上限まで、それでも足りなければ使われていない作り置きをすべて）。
# それでも足りなければ、何も作らずに中止する。動いているイメージと控えのタグ（prev-）には触れない
# （docs/design/installer.md §5.1）
ensure_build_space() {
  _es_root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null </dev/null || true)
  _es_av=$(dir_avail_kb "$_es_root")
  [ -n "$_es_av" ] || return 0
  [ "$_es_av" -lt "$NEED_KB" ] || return 0
  say "Dockerの保存場所の空きが約$(format_kb "$_es_av")で、20 GBに不足しているため、使用していないビルドキャッシュと名前のないイメージを整理します。"
  docker image prune -f --filter "label=com.docker.compose.project=$PROJECT_NAME" >/dev/null 2>&1 </dev/null || true
  prune_cache_quiet || true
  _es_av=$(dir_avail_kb "$_es_root")
  if [ -n "$_es_av" ] && [ "$_es_av" -lt "$NEED_KB" ]; then
    prune_cache_quiet all || true
    _es_av=$(dir_avail_kb "$_es_root")
  fi
  if [ -n "$_es_av" ] && [ "$_es_av" -lt "$NEED_KB" ]; then
    die "整理しても、Dockerの保存場所（$_es_root）の空きが約$(format_kb "$_es_av")で、20 GBに不足しています。$(space_breakdown)イメージを作成せずに中止しました（動作しているコンテナには触れていません）。"
  fi
  [ -z "$_es_av" ] || say "整理して、空きが約$(format_kb "$_es_av")になりました。"
}

# 使っていない古いイメージと、古いビルドの作り置きを片づける。失敗しても、更新は成功として終える（注意を出すだけ）
cleanup_docker() {
  _root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null </dev/null || true)
  _avail_before=$(dir_avail_kb "$_root")

  # 残すイメージ：動いているコンテナのイメージ、composeのタグが指すイメージ、1つ前のバージョン（previous-images）、
  # 復元の記録（previous-release・previous-release.new）のイメージ。復元の記録のイメージは、次の更新まで消さない（docs/design/release-update.md §8.3）
  _keep=$(project_image_ids)
  if [ -f "$PREV_IMAGES_FILE" ]; then
    _keep="$_keep
$(cat "$PREV_IMAGES_FILE")"
  fi
  _keep="$_keep
$(record_image_ids "$PREV_RELEASE_FILE")
$(record_image_ids "$PREV_RELEASE_NEW")"
  for _t in $(compose_all config 2>/dev/null | sed -n 's/^[[:space:]]*image:[[:space:]]*//p' | sort -u || true); do
    _id=$(docker image inspect --format '{{.Id}}' "$_t" 2>/dev/null </dev/null || true)
    [ -z "$_id" ] || _keep="$_keep
$_id"
  done

  # 消す候補：Mirune（Composeのプロジェクト）が作ったイメージ。古いビルドで名前を失ったものは、ラベルで見つける
  _cands=$(
    {
      docker image ls --no-trunc --filter "label=com.docker.compose.project=$PROJECT_NAME" --format '{{.ID}}'
      docker image ls --no-trunc --filter 'reference=mirune-web:*' --filter 'reference=*/mirune-web:*' \
        --filter 'reference=mirune-worker:*' --filter 'reference=*/mirune-worker:*' \
        --filter 'reference=mirune-mirakc:*' --filter 'reference=*/mirune-mirakc:*' \
        --filter 'reference=mirune-asr:*' --filter 'reference=*/mirune-asr:*' --format '{{.ID}}'
    } 2>/dev/null </dev/null | sort -u || true
  )
  _removed=0
  # 動いているイメージを調べられなかったとき（docker psの失敗など）は、残す一覧が不確かなので、イメージは消さない
  [ -n "$(project_image_ids)" ] || _cands=''
  # 控えのタグのうち、復元の記録にないもの（2つ前のバージョン）を外す。残すイメージに付いているものは外さない
  # （名前が1つのみのイメージから外すと、イメージごと削除されるため）
  if [ -n "$_cands" ]; then
    _want=$(
      for _f in "$PREV_RELEASE_FILE" "$PREV_RELEASE_NEW"; do
        [ -f "$_f" ] || continue
        sed -n 's/^image=\([^ ]*\) .*/\1/p' "$_f" | while IFS= read -r _t; do prev_image_tag "$_t"; done
      done
    )
    docker image ls --no-trunc --filter 'reference=mirune-web:prev-*' --filter 'reference=*/mirune-web:prev-*' \
      --filter 'reference=mirune-worker:prev-*' --filter 'reference=*/mirune-worker:prev-*' \
      --filter 'reference=mirune-asr:prev-*' --filter 'reference=*/mirune-asr:prev-*' \
      --filter 'reference=mirune-guard:prev-*' --filter 'reference=*/mirune-guard:prev-*' \
      --format '{{.Repository}}:{{.Tag}} {{.ID}}' 2>/dev/null </dev/null | while IFS=' ' read -r _pt _pid; do
      case "$_pt" in *:prev-*) ;; *) continue ;; esac
      if list_has "$_want" "$_pt" || list_has "$_keep" "$_pid"; then continue; fi
      docker image rm "$_pt" >/dev/null 2>&1 </dev/null || true
    done
  fi
  for _id in $_cands; do
    if list_has "$_keep" "$_id"; then continue; fi
    # 使っているコンテナがあれば、dockerが断る（その場合は数えない）
    if docker image rm "$_id" >/dev/null 2>&1 </dev/null; then _removed=$((_removed + 1)); fi
  done

  # ビルドの作り置き（Docker全体で共有。Mirune分だけは選べない）。合計がCACHE_MAXを超えた分だけを、使われていない古い順に消す。
  # 日数で消すと、入力が変わらず作り直されない段（文字起こしの部品など）の作り置きまで消え、次の更新で作り直しになる
  _cache_ok=0
  if prune_cache_quiet; then _cache_ok=1; fi

  _avail_after=$(dir_avail_kb "$_root")
  _freed=0
  if [ -n "$_avail_before" ] && [ -n "$_avail_after" ] && [ "$_avail_after" -gt "$_avail_before" ]; then
    _freed=$((_avail_after - _avail_before))
  fi
  if [ "$_cache_ok" -eq 0 ]; then
    say "注意：ビルドキャッシュを整理できませんでした（更新は完了しています）。手動で整理するときは、docker builder prune -f ${CACHE_FLAG} ${CACHE_MAX} を実行してください。"
  fi
  if [ "$_removed" -eq 0 ] && [ "$_freed" -eq 0 ]; then
    [ "$_cache_ok" -eq 0 ] || say '整理するものは見つかりませんでした。'
  else
    # 古いイメージがなかったときは「0個」と言わず、作り置きのみを言う
    _what='ビルドキャッシュ'
    [ "$_removed" -eq 0 ] || _what="使用していない古いイメージ${_removed}個とビルドキャッシュ"
    if [ "$_freed" -gt 0 ]; then
      say "${_what}を整理し、空きが約$(format_kb "$_freed")増えました。"
    else
      say "${_what}を整理しました。"
    fi
  fi
}

# --- 準備 ------------------------------------------------------------------

cd "$DEPLOY_DIR"

step prereq '前提の確認'
command -v docker >/dev/null 2>&1 || die 'dockerコマンドが見つかりません。'
[ -f compose.yml ] || die "compose.ymlが見つかりません（$DEPLOY_DIR）。deployディレクトリで実行してください。"
docker info >/dev/null 2>&1 </dev/null || die 'Dockerに接続できません。rootかdockerグループの利用者で実行してください。'
say "composeファイル：${COMPOSE_FILE:-（環境変数なし。deploy/.env のCOMPOSE_FILEかcompose.yml）}"
if env_version_conflict "$DEPLOY_DIR/.env"; then die "$ENV_VERSION_CONFLICT_TEXT"; fi

live=$(docker info --format '{{.LiveRestoreEnabled}}' 2>/dev/null </dev/null || true)
if [ "$live" != 'true' ]; then
  warn 'Dockerのlive-restoreが有効ではありません。Docker自体を更新・再起動すると、全録のコンテナも停止します。手順書の5x「Dockerのlive-restore」に従って有効にしてください。'
fi
if profiles_include recording "$DEPLOY_DIR/.env"; then
  warn 'COMPOSE_PROFILESにrecordingが含まれています。docker compose up -dのみで全録も再作成される状態です。recordingを削除してください。'
fi
# 置き場所の目印（docs/design/installer.md §17.2）。まだ置いていない環境は動くが、録画用のディスクが外れたときに
# ルートのディスクへ書くのを止められない。置くのはインストーラー（置き場所の確かめとsudoが要るため、ここでは置かない）
if [ -f "$DEPLOY_DIR/.env" ] && ! grep -q '^MIRUNE_STORAGE_MARKERS=' "$DEPLOY_DIR/.env"; then
  say '情報：録画用のディスクの目印がまだ配置されていません。ディスクが外れたときに、ルートのディスクへ録画しないようにするには、./install/install.sh --regenerate-compose を実行してから、もう一度この更新を実行してください（docs/runbook/install.md の7.1）。'
fi
# LAN越しのカードリーダーは廃止した（docs/design/tuner-pc-decode.md §5.3）。待機のサービスの削除には管理者の権限が要るので、
# ここでは削除せず、インストーラーの実行を案内する（目印の案内と同じ扱い）。LAN越しを使用していた環境は、カードを移すまで復号できない
if [ -f "${UPDATE_FS_ROOT-}$CARD_USBIP_UNIT" ]; then
  say '情報：LAN越しのカードリーダーは廃止しました。./install/install.sh --regenerate-compose で、待機のサービス（mirune-card-usbip.service）を削除してください。'
fi
if [ -f "$(data_dir "$DEPLOY_DIR/.env")/mirakc-a/card-remote.conf" ]; then
  warn 'LAN越しのカードリーダーを使用する設定です。LAN越しのカードリーダーは廃止したため、この更新のあとは復号できません。カードリーダーをチューナーPCかこのマシンに接続してください（docs/runbook/install.md）。'
fi
IMAGES_BEFORE=$(project_image_ids)
step_done

# --- 全録の状態を控える -----------------------------------------------------

step recording-state '全録（mirakc-a）の現在の状態'
A_CID=$(find_a_container)
RUNNING_IMAGE=''
RUNNING_FP=''
RUNNING_HASH=''
if [ -n "$A_CID" ]; then
  RUNNING_IMAGE=$(docker inspect --format '{{.Image}}' "$A_CID" 2>/dev/null </dev/null || true)
  # タグが付け替わったあとは、動いているコンテナのイメージを引けないことがある（その場合は空）
  [ -z "$RUNNING_IMAGE" ] || RUNNING_FP=$(image_fingerprint "$RUNNING_IMAGE" || true)
  RUNNING_HASH=$(docker inspect --format '{{ index .Config.Labels "com.docker.compose.config-hash" }}' "$A_CID" 2>/dev/null </dev/null || true)
  say "mirakc-aのコンテナID：$(short_id "$A_CID")"
else
  say 'mirakc-aのコンテナは、まだ作成されていません。'
fi
step_done

CONFIG_TMP=$(mktemp)
TMP_FILES="$CONFIG_TMP"
compose_all config mirakc-a >"$CONFIG_TMP"
IMAGE_TAG=$(sed -n 's/^[[:space:]]*image:[[:space:]]*//p' "$CONFIG_TMP" | head -n 1)

# --- 見込み（--plan。docs/design/release-update.md §7.2） ---------------------------------
# 何もbuildせず、何も置き換えない。新しい木（UPDATE_PLAN_TREE。self-update.shが取得して展開したもの。なければこの木）の
# 定義とファイルを、動作しているコンテナと比べる。composeのプロジェクトのディレクトリと.envは、この環境のもの

# 空白区切りの語を、JSONの文字列の配列にする
json_words() {
  _jw=''
  for _w in $1; do _jw="$_jw${_jw:+,}$(json_string "$_w")"; done
  printf '[%s]' "$_jw"
}
# 値が整数ならそのまま、そうでなければnull
json_int() {
  case "$1" in '' | *[!0-9]*) printf 'null' ;; *) printf '%s' "$1" ;; esac
}

run_plan() {
  step plan '見込みの作成（何もbuild・再作成しません）'
  _tree=${UPDATE_PLAN_TREE:-$REPO_DIR}
  _tree=$(cd "$_tree" 2>/dev/null && pwd) || die "見込みの対象のソースがありません：${UPDATE_PLAN_TREE:-$REPO_DIR}"
  _mirakc_dir=$_tree/deploy/mirakc
  [ -n "${UPDATE_PLAN_TREE-}" ] || _mirakc_dir=$MIRAKC_IMAGE_DIR

  # 新しい木のcomposeファイル。同じ名前が新しい木にあればそれ、なければこの環境のもの（compose.local.ymlなど）
  _pc=${COMPOSE_FILE:-$(dotenv_value "$DEPLOY_DIR/.env" COMPOSE_FILE)}
  _pc=${_pc:-compose.yml}
  _plan_files=''
  _ifs=$IFS
  IFS=:
  for _f in $_pc; do
    case "$_f" in
      /*) _pf=$_f ;;
      *) if [ -f "$_tree/deploy/$_f" ]; then _pf=$_tree/deploy/$_f; else _pf=$DEPLOY_DIR/$_f; fi ;;
    esac
    _plan_files="$_plan_files${_plan_files:+:}$_pf"
  done
  IFS=$_ifs
  if [ -n "${UPDATE_PLAN_TREE-}" ]; then
    plan_compose() { COMPOSE_FILE=$_plan_files docker compose --project-directory "$DEPLOY_DIR" "$@" </dev/null; }
  else
    plan_compose() { docker compose "$@" </dev/null; }
  fi

  # 全録：イメージの入力の指紋（ラベル）、composeの定義、deploy/mirakc/ の記録との比較
  _rec=absent
  _changes=''
  _unknown=''
  _stations=''
  _new_mirakc=${UPDATE_PLAN_MIRAKC_HASH:-$(mirakc_build_hash "$_mirakc_dir" || true)}
  if [ -n "$A_CID" ]; then
    _rc=0
    compare_values "$(container_build_hash "$A_CID")" "$_new_mirakc" || _rc=$?
    case "$_rc" in 1) _changes="$_changes image" ;; 2) _unknown="$_unknown image" ;; esac
    _new_def=$(plan_compose --profile '*' config --hash mirakc-a 2>/dev/null | awk '$1 == "mirakc-a" { print $2 }' | head -n 1 || true)
    _rc=0
    compare_values "$RUNNING_HASH" "$_new_def" || _rc=$?
    case "$_rc" in 1) _changes="$_changes definition" ;; 2) _unknown="$_unknown definition" ;; esac
    _rc=0
    compare_files "$STATE_DIR" "$_mirakc_dir" || _rc=$?
    case "$_rc" in 1) _changes="$_changes files" ;; 2) _unknown="$_unknown files" ;; esac
    if [ -n "$_changes" ]; then _rec=needed; elif [ -n "$_unknown" ]; then _rec=unknown; else _rec=none; fi
    _body=$(timeshift_body "$A_CID")
    if [ -n "$_body" ]; then _sum=$(printf '%s' "$_body" | timeshift_summary); _stations=${_sum#* }; fi
  fi
  case "$_rec" in
    needed) say '全録（mirakc-a）の再作成が必要です（録画が数十秒から約85秒中断します）。' ;;
    unknown) say '全録（mirakc-a）の再作成が必要かどうか、判定できない項目があります。' ;;
    none) say '全録（mirakc-a）の再作成は不要です。' ;;
    *) say 'mirakc-aのコンテナは、まだ作成されていません。' ;;
  esac

  # 作成するイメージ（入力の指紋がラベルと違うもの。need_buildと同じ判定）
  _services=$(plan_compose config --services 2>/dev/null || true)
  _builds=''
  _worker=false
  for _svc in web worker asr guard mirakc-a; do
    case "$_svc" in
      web) _fp=$(web_build_hash "$_tree" || true) ;;
      worker) _fp=$(worker_build_hash "$_tree" || true) ;;
      asr) _fp=$(asr_build_hash "$_tree" || true) ;;
      guard) _fp=$(guard_build_hash "$_tree" || true) ;;
      *) _fp=$_new_mirakc ;;
    esac
    if [ "$_svc" != mirakc-a ]; then printf '%s\n' "$_services" | grep -qx "$_svc" || continue; fi
    _img=$(plan_compose --profile '*' config "$_svc" 2>/dev/null | config_service_image "$_svc" || true)
    if [ -n "$_img" ] && image_is_current "$_img" "$_fp"; then continue; fi
    _builds="$_builds $_svc"
    [ "$_svc" != worker ] || _worker=true
  done
  [ -z "${_builds# }" ] || say "作成するイメージ：${_builds# }"
  _last_build=''
  [ ! -f "$PREV_RELEASE_FILE" ] || _last_build=$(sed -n 's/^build_seconds=//p' "$PREV_RELEASE_FILE" | tail -n 1)

  # マイグレーション：新しい木の数と、適用済みの数
  ACTIVE=$_services
  _applied=$(applied_migrations)
  _total=$(grep -c '"tag"' "$_tree/packages/shared/src/db/migrations/meta/_journal.json" 2>/dev/null || true)
  _pending=''
  if [ -n "$_applied" ] && [ -n "$_total" ] && [ "$_total" -ge "$_applied" ]; then _pending=$((_total - _applied)); fi

  # Dockerの保存場所の空き（インストーラーの前提と同じ20 GB）。足りなくても、使われていないビルドの作り置きを
  # 消せば足りるなら、更新は開始できる（作る前にensure_build_spaceが片づける）
  _need_kb=$NEED_KB
  _avail=$(dir_avail_kb "$(docker info --format '{{.DockerRootDir}}' 2>/dev/null </dev/null || true)")
  _reclaim=$(docker_df_kb 'Build Cache' Reclaimable)
  _images_kb=$(docker_df_kb Images Size)
  _cache_kb=$(docker_df_kb 'Build Cache' Size)
  _enough=null
  _cleanup=false
  if [ -n "$_avail" ]; then
    if [ "$_avail" -ge "$_need_kb" ]; then
      _enough=true
    elif [ -n "$_reclaim" ] && [ $((_avail + _reclaim)) -ge "$_need_kb" ]; then
      _enough=true
      _cleanup=true
      say "Dockerの保存場所の空きが約$(format_kb "$_avail")で、20 GBに不足しています。イメージを作成する前に、使用していないビルドキャッシュ（約$(format_kb "$_reclaim")）を整理します。"
    else
      _enough=false
      warn "Dockerの保存場所の空きが不足しています（約$(format_kb "$_avail")。20 GB以上が必要です）。$(space_breakdown)"
    fi
  fi

  # 変換中の番組、視聴中の再生、予約録画中、バックアップの保存先（管理コマンドupdate info。古いバージョンにはないのでnull）
  _info=$(mirune_admin update info --json 2>/dev/null | tail -n 1 || true)
  case "$_info" in '{'*'}') ;; *) _info=null ;; esac

  step_done
  FINISHED=1
  printf '{"recording":{"state":"%s","changes":%s,"unknown":%s,"stations":%s},"build":{"services":%s,"lastSeconds":%s},"workerReplaced":%s,"migrations":{"applied":%s,"total":%s,"pending":%s},"disk":{"availableKb":%s,"requiredKb":%s,"enough":%s,"cleanup":%s,"reclaimableKb":%s,"imagesKb":%s,"buildCacheKb":%s},"info":%s,"warnings":%s}\n' \
    "$_rec" "$(json_words "$_changes")" "$(json_words "$_unknown")" "$(json_int "$_stations")" \
    "$(json_words "$_builds")" "$(json_int "$_last_build")" "$_worker" \
    "$(json_int "$_applied")" "$(json_int "$_total")" "$(json_int "$_pending")" \
    "$(json_int "$_avail")" "$_need_kb" "$_enough" "$_cleanup" "$(json_int "$_reclaim")" "$(json_int "$_images_kb")" \
    "$(json_int "$_cache_kb")" "$_info" "$WARNINGS" >&8
  exit 0
}

if [ "$PLAN_ONLY" -eq 1 ]; then run_plan; fi

# --- 基準の記録 ------------------------------------------------------------

if [ "$BASELINE_ONLY" -eq 1 ]; then
  step baseline '基準の記録'
  [ -n "$A_CID" ] || die 'mirakc-aのコンテナがまだありません。作成してから実行してください。'
  record_files_baseline "$STATE_DIR" "$MIRAKC_IMAGE_DIR" || die 'deploy/mirakc/ の内容を記録できませんでした。'
  TAG_FP=''
  [ -z "$IMAGE_TAG" ] || TAG_FP=$(image_fingerprint "$IMAGE_TAG" || true)
  if [ -n "$RUNNING_FP" ]; then
    record_image_baseline "$STATE_DIR" "$RUNNING_FP"
    say '動作しているmirakc-aのイメージの中身を、基準として記録しました。'
  elif [ -n "$TAG_FP" ]; then
    record_image_baseline "$STATE_DIR" "$TAG_FP"
    say "注意：動作しているmirakc-aのイメージを確認できなかったため、現在の${IMAGE_TAG}の中身が、動作しているものと同じとみなして記録しました。"
    say '異なる可能性があるとき（buildのみして再作成していないなど）は、--include-recordingで再作成して揃えてください。'
  else
    die "イメージの中身を確認できませんでした（$IMAGE_TAG）。buildしてから実行してください。"
  fi
  say 'deploy/mirakc/ の内容も、基準として記録しました。mirakc-aが最新の状態で動作していることを確認してから実行してください。'
  FINISHED=1
  exit 0
fi

# --- 元のバージョンのイメージへの切り替え（--rollback。docs/design/release-update.md §8.2の2） ---------------
# 記録（image=<composeのタグ> <イメージのID>）のIDに、タグを付け直す。全録と予約・視聴用が使用するmirakcのイメージは
# 戻さない（全録を再作成しないため）。付け直す前に、すべてのイメージが残っていることを確かめる（足りなければ何も変更しない）

# $1=composeのタグ。mirakcのイメージ（全録と予約・視聴用）なら成功
is_mirakc_tag() {
  case "$1" in *mirune-mirakc:*) return 0 ;; esac
  return 1
}

rollback_retag() {
  step retag '元のバージョンのイメージへの切り替え'
  _rt_list=$(sed -n 's/^image=//p' "$ROLLBACK_RECORD")
  [ -n "$_rt_list" ] || die '復元の記録に、元のバージョンのイメージがありません（何も変更していません）。'
  _rt_n=0
  while IFS=' ' read -r _rt_tag _rt_id; do
    [ -n "$_rt_tag" ] || continue
    is_mirakc_tag "$_rt_tag" && continue
    printf '%s\n' "$_rt_tag" | grep -Eqx '[A-Za-z0-9._/:-]+' || die "復元の記録のタグの形が不正です：$_rt_tag"
    printf '%s\n' "$_rt_id" | grep -Eqx 'sha256:[0-9a-f]+' || die "復元の記録のイメージのIDの形が不正です：$_rt_id"
    docker image inspect --format '{{.Id}}' "$_rt_id" >/dev/null 2>&1 </dev/null ||
      die "元のバージョンのイメージ（${_rt_tag}）が残っていないため、復元できません（何も変更していません）。"
    _rt_n=$((_rt_n + 1))
  done <<EOF
$_rt_list
EOF
  [ "$_rt_n" -gt 0 ] || die '復元の記録に、元のバージョンのイメージがありません（何も変更していません）。'
  # ここからタグを付け替える（コンテナはまだ置き換えない）
  CHANGED=1
  while IFS=' ' read -r _rt_tag _rt_id; do
    [ -n "$_rt_tag" ] || continue
    is_mirakc_tag "$_rt_tag" && continue
    docker tag "$_rt_id" "$_rt_tag" </dev/null || die "イメージのタグ（${_rt_tag}）を付け直せませんでした。"
    say "${_rt_tag}を、元のバージョンのイメージ（$(short_id "${_rt_id#sha256:}")）に切り替えました。"
  done <<EOF
$_rt_list
EOF
  say '全録（mirakc-a）のイメージは切り替えません（全録は中断しません）。'
  step_done
}

# --- build -----------------------------------------------------------------

# buildの設定の置き場を作る（所有者はこの実行の利用者。rootならon_exitでdeploy/の所有者に戻す）
mkdir -p "$BUILDX_CONFIG" 2>/dev/null || true
# 更新の前の状態を記録する（タグが付け替わる前に、タグとイメージのIDの対応を読む）。復元では記録しない
if [ "$APPLY" -eq 1 ] && [ "$ROLLBACK" -eq 0 ]; then prev_release_begin; fi

A_DECISION=none
if [ "$ROLLBACK" -eq 1 ]; then
  rollback_retag
else
  step build 'build（動作しているコンテナには触れません）'
fi
# サービスごとに、作るときの入力の指紋を計算する。イメージのラベルmirune.build-hashに入り（compose.ymlのbuild.args）、
# 次の更新で同じなら、そのサービスは作り直さない（docs/design/installer.md §5）。計算できなければ空にし、作る。
# mirakcのイメージは、全録（A）と予約・視聴用（B）で同じ
# 画面に出すバージョン（webとworkerのイメージに焼き込む。compose.ymlのbuild.args）。読めなければ空で、dev になる
MIRUNE_APP_VERSION=$(app_version "$REPO_DIR" || true)
export MIRUNE_APP_VERSION
[ -z "$MIRUNE_APP_VERSION" ] || say "バージョン：$MIRUNE_APP_VERSION"
MIRUNE_MIRAKC_BUILD_HASH=$(mirakc_build_hash "$MIRAKC_IMAGE_DIR" || true)
MIRUNE_WEB_BUILD_HASH=$(web_build_hash "$REPO_DIR" || true)
MIRUNE_WORKER_BUILD_HASH=$(worker_build_hash "$REPO_DIR" || true)
MIRUNE_ASR_BUILD_HASH=$(asr_build_hash "$REPO_DIR" || true)
MIRUNE_GUARD_BUILD_HASH=$(guard_build_hash "$REPO_DIR" || true)
# 復元では、mirakcのイメージを切り替えないので、予約・視聴用の比較は今のタグのイメージの指紋で行う
if [ "$ROLLBACK" -eq 1 ] && [ -n "$IMAGE_TAG" ]; then MIRUNE_MIRAKC_BUILD_HASH=$(image_build_hash "$IMAGE_TAG"); fi
export MIRUNE_MIRAKC_BUILD_HASH MIRUNE_WEB_BUILD_HASH MIRUNE_WORKER_BUILD_HASH MIRUNE_ASR_BUILD_HASH MIRUNE_GUARD_BUILD_HASH

# 復元では、buildも全録の変更の判定も行わない（全録には触れない）
if [ "$ROLLBACK" -eq 0 ]; then

# $1=サービス $2=入力の指紋。作るなら成功。イメージがない、ラベルがない、指紋が違う、--rebuildのどれかなら作る
need_build() {
  [ "$REBUILD" -eq 0 ] || return 0
  _img=$(compose_all config "$1" 2>/dev/null | config_service_image "$1" || true)
  if [ -n "$_img" ] && image_is_current "$_img" "$2"; then
    say "$1は、作成するときの入力が変わっていないため、再作成しません。"
    return 1
  fi
  return 0
}

# 音声の文字起こし（asr。profile asrがあるときだけ）。モデルの置き場は、動作ユーザーの持ち主でインストーラーが作る
# （ないままDockerに作らせると、持ち主がrootになり、モデルを取得できない）。更新では、入れていない環境に足さない
BUILD_ACTIVE=$(compose config --services)
BUILD_LIST=''
MIRAKC_BUILD=0
need_build mirakc-a "$MIRUNE_MIRAKC_BUILD_HASH" && MIRAKC_BUILD=1
# 見張り（guard）も、入力（deploy/storage・deploy/lib）が変われば作り直す。作らないと、名前の同じ古いイメージのまま動く
for _svc in web worker asr guard mirakc-b; do
  printf '%s\n' "$BUILD_ACTIVE" | grep -qx "$_svc" || continue
  case "$_svc" in
    web) _fp=$MIRUNE_WEB_BUILD_HASH ;;
    worker) _fp=$MIRUNE_WORKER_BUILD_HASH ;;
    asr) _fp=$MIRUNE_ASR_BUILD_HASH ;;
    guard) _fp=$MIRUNE_GUARD_BUILD_HASH ;;
    *) [ "$MIRAKC_BUILD" -eq 1 ] && BUILD_LIST="$BUILD_LIST $_svc"; continue ;;
  esac
  if [ "$_svc" = asr ]; then
    # 置き場の確認は、作らなくても行う（更新の前提）
    _asr_dir=$(asr_models_dir "$DEPLOY_DIR/.env")
    [ -d "$_asr_dir" ] || die "音声の文字起こしのモデルの置き場所（$_asr_dir）がありません。./install/install.sh --reconfigure で作成してください（Dockerに作らせると、所有者がrootになります）。"
  fi
  if need_build "$_svc" "$_fp"; then
    BUILD_LIST="$BUILD_LIST $_svc"
    [ "$_svc" != asr ] || say '音声の文字起こし（asr）のイメージを作成します。作成するときの取得（CUDAの部品など、約1.5GB）は帯域を制限できないため、ネットワーク越しに受信している全録に、受信の中断が発生することがあります。変換と全録は停止しません。'
  fi
done
if [ -n "$BUILD_LIST" ] || [ "$MIRAKC_BUILD" -eq 1 ]; then
  ensure_build_space
  BUILD_RAN=1
fi
BUILD_STARTED=$(date +%s)
# 1つずつ作る。compose buildは既定で同時に作り、始まりのディスクの書き込みが重なって、全録の地デジに
# CCのエラーが出るため。時間は少し延びる
for _svc in $BUILD_LIST; do
  compose build "$_svc"
done
# mirakc-aは、予約・視聴用（B）と同じイメージ。Bを入れていない環境でも作る
if [ "$MIRAKC_BUILD" -eq 1 ]; then compose_all build mirakc-a; fi
if [ -n "$BUILD_LIST" ] || [ "$MIRAKC_BUILD" -eq 1 ]; then prev_release_put build_seconds "$(($(date +%s) - BUILD_STARTED))"; fi
step_done

# --- 全録の変更の判定 ------------------------------------------------------

step recording-judge '全録（mirakc-a）の変更の判定'
BUILT_FP=''
[ -z "$IMAGE_TAG" ] || BUILT_FP=$(image_fingerprint "$IMAGE_TAG" || true)
# 基準は、mirakc-aを作ったときの記録。なければ、動いているコンテナのイメージを引けるときだけそれを使う
BASE_FP=$(read_image_baseline "$STATE_DIR")
[ -n "$BASE_FP" ] || BASE_FP=$RUNNING_FP
CURRENT_HASH=$(compose_all config --hash mirakc-a 2>/dev/null | awk '$1 == "mirakc-a" { print $2 }' | head -n 1 || true)

REPORT=''
if [ -n "$A_CID" ]; then
  REPORT=$(a_change_report "$BASE_FP" "$BUILT_FP" "$RUNNING_HASH" "$CURRENT_HASH" "$MIRAKC_IMAGE_DIR" "$STATE_DIR")
fi
CHANGES=$(printf '%s\n' "$REPORT" | grep '^changed:' || true)
[ -z "$CHANGES" ] || A_CHANGES_FOUND=1

if [ -z "$A_CID" ]; then
  if [ "$INCLUDE_RECORDING" -eq 1 ]; then
    say '未作成のmirakc-aを作成します（--include-recording）。'
    A_DECISION=recreate
  else
    say 'mirakc-aは作成されていないため、このコマンドでは作成しません。全録を開始するときは --include-recordingを指定するか、手順書の手順で作成してください。'
  fi
elif [ -z "$CHANGES" ]; then
  say '全録（mirakc-a）に変更はありません。再作成しません。'
else
  say '全録（mirakc-a）に、次の変更があります。'
  printf '%s\n' "$CHANGES" | while IFS= read -r line; do
    case "$line" in
      changed:image) say '  ・イメージが新しくなっています' ;;
      changed:definition) say '  ・composeのmirakc-aの定義が変更されています（確認：docker compose config mirakc-a）' ;;
      changed:files) say '  ・deploy/mirakc/ の内容が変更されています' ;;
    esac
  done
  say '全録を再作成すると、録画が数十秒から約85秒中断します。短い間に2回続けると、番組を1本まるごと失うことがあります。'
  if [ "$CHECK_ONLY" -eq 1 ]; then
    say '（--checkのため、確認も再作成もしません）'
  elif [ "$INCLUDE_RECORDING" -eq 1 ]; then
    say '--include-recordingが指定されているため、全録も再作成します。'
    A_DECISION=recreate
  else
    say '本体の更新は進めます。全録も再作成する場合は、yesと入力してください（それ以外は再作成しません）。'
    printf '全録を再作成しますか？ [yes/no] '
    answer=''
    read -r answer || answer=''
    if [ "$answer" = 'yes' ]; then
      A_DECISION=recreate
    else
      say '全録は再作成しません。あとで再作成するときは、--include-recordingを指定して実行してください。'
    fi
  fi
fi
if [ -n "$A_CID" ]; then
  for token in $(printf '%s\n' "$REPORT" | grep '^unknown:' || true); do
    case "$token" in
      unknown:files) say '注意：deploy/mirakc/ の前回の記録がないため、その変更は判定できません（--baselineで記録できます）。' ;;
      unknown:definition) say '注意：mirakc-aの定義のハッシュの読み取りに失敗したため、定義の変更は判定できません。' ;;
      unknown:image) say '注意：動作しているmirakc-aのイメージの中身の基準がないため、イメージの変更は判定できません（mirakc-aが最新だと確認できたら、--baselineで記録できます）。' ;;
    esac
  done
fi
step_done

fi # 復元ではない（build・全録の変更の判定）

if [ "$CHECK_ONLY" -eq 1 ]; then
  FINISHED=1
  say ''
  say '--checkのため、ここで終了します。何も再作成していません。'
  exit 0
fi

# 更新の最中の印（コンテナを作り直す間）。ホストの見張り（deploy/storage/watch.sh）は、これがある間、止まっている全録を
# 起こし直さない（docs/design/recording-stability.md §4）。終わるか中断すれば外す（on_exit）。見張りはpidが生きているかも見る
if mkdir -p "$STATE_DIR" 2>/dev/null; then printf '%s\n' "$$" >"$STATE_DIR/running" 2>/dev/null && RUNNING_PLACED=1 || true; fi
# ここからコンテナ（データベースとキューを含む）に触れる
CHANGED=1
if [ -f "$DEPLOY_DIR/.env" ]; then ensure_resource_limits "$DEPLOY_DIR/.env"; fi

# --- 本体の更新 ------------------------------------------------------------

ACTIVE=$(compose config --services)

STORES=''
for s in postgres redis; do
  if has_service "$s"; then STORES="$STORES $s"; fi
done
if [ -n "$STORES" ]; then
  step stores "データベースとキュー（変更があるときのみ再作成されます）：$STORES"
  # shellcheck disable=SC2086
  compose up -d --wait --no-deps $STORES
  step_done
fi

# 初期設定が済んでいるか（webのsetup-stateと同じ決め方：完了の印がある、または全録している局がある）。
# 済んでいない間は、チューナーと全録の設定がまだないのが当たり前なので、そのための警告は「情報」に下げる。
# 読めなかったときは、済んでいるものとして扱う（本当の失敗を見逃さない）
BEFORE_SETUP=0
if has_service postgres; then
  _setup=$(compose exec -T -e PGAPPNAME=mirune-update postgres psql -U mirune -d mirune -Atc \
    "select (exists (select 1 from settings where key = 'setup.wizard' and (value->>'status' = 'completed' or value->>'completedAt' is not null)) or exists (select 1 from channels where timeshift_enabled))" 2>/dev/null || true)
  if [ "$_setup" = f ]; then BEFORE_SETUP=1; fi
fi

if [ "$ROLLBACK" -eq 0 ] && has_service db-migrate; then
  if [ "$DB_BACKUP" -eq 1 ] && has_service postgres; then
    # マイグレーションは進む向きにしか動かない。失敗したり、新しいバージョンに不具合があったりして戻したいときに、
    # この更新の直前の状態へ戻せるよう、先に1回取る（毎日のバックアップは最大1日前のため）。戻し方は手順書の
    # 「バックアップから戻す」。取れなければ中止する（バックアップの置き場のディスクが外れているときも）
    step db-backup 'データベースのバックアップ（マイグレーションの前に1回）'
    if BACKUP_OUT=$(mirune_admin backup now); then
      [ -z "$BACKUP_OUT" ] || printf '%s\n' "$BACKUP_OUT"
      # 復元に使う名前（管理コマンドの「バックアップを取った：<名前>（」）
      BACKUP_NAME=$(printf '%s\n' "$BACKUP_OUT" | sed -n 's/^バックアップを取った：\([A-Za-z0-9._-]*\).*/\1/p' | head -n 1)
      [ -z "$BACKUP_NAME" ] || prev_release_put backup "$BACKUP_NAME"
      [ -z "$BACKUP_NAME" ] || prev_release_put backup_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
      step_done
    else
      [ -z "$BACKUP_OUT" ] || printf '%s\n' "$BACKUP_OUT"
      die 'マイグレーションの前のバックアップの作成に失敗したため、更新を中止しました（何も再作成していません）。バックアップの保存先（ディスクの接続とマウント）を確認してから、もう一度実行してください。バックアップを省略するときは --no-db-backup を指定します。'
    fi
  fi
  step db-migrate 'db-migrate（マイグレーションと初期値）'
  prev_release_put migrations_before "$(applied_migrations)"
  compose run --rm --no-deps db-migrate
  prev_release_put migrations_after "$(applied_migrations)"
  step_done
fi

# workerは、イメージか定義が変わるときだけ再作成される（Composeの基準）。再作成されるなら、変換中の番組を最初から
# やり直しにさせないよう、先に受け付けを止めて、終わるのを待つ。CMの解析は待たない（止まって待ちに戻り、新しいworkerが
# やり直す）。webだけが変わるときはworkerに触れない
WORKER_RECREATE=0
if has_service worker; then
  W_CID=$(compose ps -aq worker 2>/dev/null | head -n 1 || true)
  if [ -z "$W_CID" ]; then
    say 'workerのコンテナは、まだ作成されていません。'
  else
    W_IMAGE_TAG=$(compose config worker 2>/dev/null | config_service_image worker || true)
    W_RUN_IMAGE=$(docker inspect --format '{{.Image}}' "$W_CID" 2>/dev/null </dev/null || true)
    W_BUILT_IMAGE=''
    [ -z "$W_IMAGE_TAG" ] || W_BUILT_IMAGE=$(docker image inspect --format '{{.Id}}' "$W_IMAGE_TAG" 2>/dev/null </dev/null || true)
    W_RUN_HASH=$(docker inspect --format '{{ index .Config.Labels "com.docker.compose.config-hash" }}' "$W_CID" 2>/dev/null </dev/null || true)
    W_CUR_HASH=$(compose config --hash worker 2>/dev/null | awk '$1 == "worker" { print $2 }' | head -n 1 || true)
    rc=0
    service_will_recreate "$W_RUN_IMAGE" "$W_BUILT_IMAGE" "$W_RUN_HASH" "$W_CUR_HASH" || rc=$?
    case "$rc" in
      0) WORKER_RECREATE=1 ;;
      2)
        WORKER_RECREATE=1
        say 'workerが変更されるかどうか確認できなかったため、変更されるものとして扱います。'
        ;;
      *) say 'workerのイメージと定義は変更されていません。置き換えません（変換とCMの解析は停止しません）。' ;;
    esac
  fi
fi

if [ "$WORKER_RECREATE" -eq 1 ]; then
  if [ "$WAIT_CONVERT" -eq 0 ]; then
    say '--no-wait-convertが指定されているため、変換の完了を待機せずにworkerを置き換えます。変換中の番組とCMの解析は最初からやり直しになります。'
  else
    step convert-wait "変換の完了の待機（workerを置き換える前に。上限${CONVERT_TIMEOUT}分、残りの目安が長ければ延長する）"
    say 'workerを置き換えると、変換中の番組は最初からやり直しになります。受け付けを停止して、変換中の番組が完了するまで待機します。'
    say 'CMの解析は待機せずに中断し、workerを置き換えたあとで最初からやり直します。'
    # 置いたあとで失敗・中断しても、on_exitが外す
    DRAIN_PLACED=1
    rc=0
    drain_wait || rc=$?
    case "$rc" in
      0) ;;
      "$EXIT_DRAIN_SKIPPED")
        # 画面の「待機せずに続行する」。合図は置いたまま（期限まで変換とCMの解析を受け付けない）で、workerを置き換える
        say '画面から「待機せずに続行する」が選択されたため、変換の完了を待機せずにworkerを置き換えます。変換中の番組は中断して変換待ちになり、置き換えたあとのworkerが最初から変換します。'
        ;;
      5)
        # 変換中のマシンが、更新の合図を知らない古いバージョン（この仕組みのないバージョン）。待っても止まらない
        say '変換中のマシンのworkerは更新の合図に対応していないバージョンのため、待機せずに置き換えます（変換中の番組は最初からやり直しになります）。次の更新から、完了を待機できるようになります。'
        ;;
      3)
        die "${CONVERT_TIMEOUT}分待機しても変換が完了しなかったため、workerは置き換えずに中止しました。完了してからもう一度実行するか、--convert-timeoutで上限を延長するか、--no-wait-convertで待機せずに置き換えてください。"
        ;;
      *) die "変換の完了を待機できませんでした（終了コード$rc）。workerは置き換えずに中止しました。" ;;
    esac
    step_done
  fi
fi

# --- データベースの復元（--rollback --restore-database。docs/design/release-update.md §8.2の4） ---------------
# 復元する更新がマイグレーションを適用していたときのみ。web・workerを停止して、更新の直前のバックアップから、元のバージョンの
# イメージの管理コマンドで戻す。戻したあとは、元のバージョンのdb-migrate（表と初期値を揃える）と、キューを空にする
# （戻す前のジョブを残さない）。全録（mirakc-a）と予約・視聴用（mirakc-b）は停止しない
DB_RESTORED=0
if [ "$ROLLBACK" -eq 1 ] && [ "$RESTORE_DB" -eq 1 ]; then
  RB_BACKUP=$(record_value "$ROLLBACK_RECORD" backup)
  printf '%s\n' "$RB_BACKUP" | grep -Eqx '[A-Za-z0-9._-]+' ||
    die '復元の記録に、データベースのバックアップの名前がありません。データベースは復元していません。'
  has_service postgres || die 'データベース（postgres）のサービスがないため、データベースを復元できません。'
  step db-restore "データベースの復元（更新の直前のバックアップ：${RB_BACKUP}）"
  _stop=''
  for _s in web worker; do
    if has_service "$_s"; then _stop="$_stop $_s"; fi
  done
  say "データベースを復元する間、画面と変換・番組情報の取り込みを停止します（${_stop# }）。全録は停止しません。"
  # shellcheck disable=SC2086 # サービス名は空白を含まない
  [ -z "$_stop" ] || compose stop $_stop
  # web・workerは停止したので、ほかの接続（guardの短い問い合わせなど）があっても戻す
  mirune_admin backup restore "$RB_BACKUP" --yes --force ||
    die "データベースを復元できませんでした（バックアップ：${RB_BACKUP}）。web・workerは停止したままです。手順書（docs/runbook/install.md の7.2）の「復元する」の手順で確認してください。"
  if has_service db-migrate; then compose run --rm --no-deps db-migrate; fi
  # キュー（BullMQ。予定・待ちのジョブ）と、データベースの行の番号を指すキーのみを消す。戻したデータベースでは番号が
  # 巻き戻り、同じ番号が別の行に付くため。予定のジョブはcoordinatorの起動が登録し直し、変換などの待ちはデータベースの行から
  # 積み直す（docs/design/release-update.md §8.2）。ワーカーの設定・見張りの状態などのほかのキーは残す（FLUSHALLはしない）
  if has_service redis; then
    compose exec -T redis sh -c 'for p in "mirune:bull:*" "mirune:convert:cancel:*" "mirune:keep-copy:cancel:*" "mirune:export:cancel:*" "mirune:cm-logo:lgd:*" "mirune:cm-logo:cancel:*" "mirune:cm-source:*"; do redis-cli --scan --pattern "$p" | xargs -r -n 500 redis-cli DEL >/dev/null || exit 1; done' ||
      warn 'キューを空にできませんでした。'
  fi
  DB_RESTORED=1
  say "データベースを、更新の直前（${RB_BACKUP}）の状態に復元しました。"
  step_done
elif [ "$ROLLBACK" -eq 1 ] && record_needs_database "$ROLLBACK_RECORD"; then
  warn 'この更新はデータベースを更新していましたが、データベースは復元していません（--restore-databaseの指定なし）。元のバージョンが新しい形のデータベースで動作しないときは、もう一度 --rollback を実行してデータベースも復元してください。'
fi

# 画面の口（webのホスト側の待ち受け）を、作り直す前に控える。普通のサーバーとしてLANの8730で
# 待ち受ける。口が変わったら、tailscale serveの向け先を替える（docs/design/plain-server.md §10）
WEB_BIND_BEFORE=''
if has_service web; then WEB_BIND_BEFORE=$(web_binding); fi

OTHERS=$(printf '%s\n' "$ACTIVE" | grep -vxE 'mirakc-a|postgres|redis|db-migrate|admin' | tr '\n' ' ' || true)
# 予約・視聴用（mirakc-b）は、設定が反映される前（初期設定の前）は、待つだけでヘルスチェックに通らない（unhealthy）。
# --waitの対象に含めると、初期設定の前の更新が止まる。別に起こし、動いていて健康だったときだけ、戻るのを待つ
WAIT_SET=$(printf '%s\n' "$OTHERS" | tr ' ' '\n' | awk 'NF && $0 != "mirakc-b"' | tr '\n' ' ')
B_HEALTHY=0
# B_KEEP=1：今のイメージ・定義と同じなので作り直さない。B_DEFER=1：新しくなるが予約録画中なので、次の更新に回す
B_KEEP=0
B_DEFER=0
if has_service mirakc-b; then
  B_CID=$(compose ps -aq mirakc-b 2>/dev/null | head -n 1 || true)
  if [ -n "$B_CID" ] && [ "$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$B_CID" 2>/dev/null </dev/null || true)" = healthy ]; then
    B_HEALTHY=1
  fi
  if [ -n "$B_CID" ] && [ "$(docker inspect --format '{{.State.Running}}' "$B_CID" 2>/dev/null </dev/null || true)" = true ]; then
    # buildのたびにイメージIDは変わるので、中身（ラベルの指紋）と定義（config-hash）で比べる。ラベルがない古いイメージは「違う」
    B_RUN_FP=$(container_build_hash "$B_CID")
    B_RUN_HASH=$(docker inspect --format '{{ index .Config.Labels "com.docker.compose.config-hash" }}' "$B_CID" 2>/dev/null </dev/null || true)
    B_CUR_HASH=$(compose config --hash mirakc-b 2>/dev/null | awk '$1 == "mirakc-b" { print $2 }' | head -n 1 || true)
    if [ -n "$MIRUNE_MIRAKC_BUILD_HASH" ] && [ "$B_RUN_FP" = "$MIRUNE_MIRAKC_BUILD_HASH" ] && [ -n "$B_RUN_HASH" ] && [ "$B_RUN_HASH" = "$B_CUR_HASH" ]; then
      B_KEEP=1
    elif [ "$BEFORE_SETUP" -eq 0 ]; then
      # 入れ替えは録画中の予約録画を途切れさせる。設定の反映を延ばす判定（findReserveBusy）と同じ条件で見る。調べられないときも延ばす
      B_BUSY=$(mirune_admin mirakc reserve-busy 2>/dev/null | sed -n 's/^busy=//p' | head -n 1 || true)
      [ "$B_BUSY" = no ] || B_DEFER=1
    fi
  fi
fi
if [ "$B_KEEP" -eq 1 ]; then
  OTHERS=$(printf '%s\n' "$OTHERS" | tr ' ' '\n' | awk 'NF && $0 != "mirakc-b"' | tr '\n' ' ')
  say '予約録画のソフト（mirakc-b）は、内容が変わっていないため、置き換えません。'
elif [ "$B_DEFER" -eq 1 ]; then
  OTHERS=$(printf '%s\n' "$OTHERS" | tr ' ' '\n' | awk 'NF && $0 != "mirakc-b"' | tr '\n' ' ')
  say '予約録画のソフト（mirakc-b）は、予約録画中のため、置き換えを次の更新に回します（古いまま動作させます）。'
fi
if [ -n "${OTHERS% }" ]; then
  step recreate "本体の再作成：${OTHERS% }"
  if [ -n "${WAIT_SET% }" ]; then
    # shellcheck disable=SC2086
    compose up -d --wait --no-deps $WAIT_SET
  fi
  if has_service mirakc-b && [ "$B_KEEP" -eq 0 ] && [ "$B_DEFER" -eq 0 ]; then
    if [ "$B_HEALTHY" -eq 1 ]; then
      compose up -d --wait --no-deps mirakc-b
    else
      say '予約録画のソフト（mirakc-b）は、設定が反映される前（初期設定の前）は、待機するのみで状態が「unhealthy」になります。起動の完了は待機しません。'
      compose up -d --no-deps mirakc-b
    fi
  fi
  step_done
fi

# 予約・視聴用（mirakc-b）の設定は、アプリが生成する。新しいバージョンで設定の中身が変わる（予約録画の置き場と
# 復号を足したなど）ことがあるので、作り直して、反映中の設定と違うときだけ反映する。Bの再起動は全録に影響しない。
# 全録（mirakc-a）の設定は、反映すると録画が途切れるので、ここでは反映しない（下で、メンテナンス時刻に反映する版を作る）
if has_service mirakc-b; then
  step config-b '予約・視聴用の設定の再作成（変更されたときのみ反映します）'
  if [ "$BEFORE_SETUP" -eq 1 ]; then
    say '  情報    予約・視聴用の設定の再作成は、初期設定の前のためスキップしました。'
  else
    rc=0
    mirune_admin mirakc generate --target b --reload-if-changed || rc=$?
    if [ "$rc" -eq "$EXIT_IMAGE_OUTDATED" ]; then
      warn '予約・視聴用の設定は、古いイメージの予約録画のソフト（mirakc-b）が新しい受信の方法に対応していないため、反映していません。予約録画のソフトを再作成する（更新コマンドをもう一度実行する）と切り替わります。'
    elif [ "$rc" -ne 0 ]; then
      warn '予約・視聴用の設定を再作成することができませんでした。予約録画が動作しないときは、docker compose run --rm --no-deps -T admin admin mirakc generate --target b --reloadを実行してください。'
    fi
  fi
  step_done
fi

if has_service web; then
  follow_web_binding "$WEB_BIND_BEFORE" "$(web_binding)"
fi
note_obsolete_env "$DEPLOY_DIR/.env"

# 入れ替えが済んだので、受け付けを再開する（新しいworkerも、合図が置かれている間は変換とCMの解析を取らずに待っていた）
if [ "$DRAIN_PLACED" -eq 1 ]; then
  step convert-resume '変換とCMの解析の受け付けの再開'
  if mirune_admin convert resume; then
    DRAIN_PLACED=0
  else
    warn "変換とCMの解析の受け付けを再開できませんでした。${CONVERT_DRAIN_MINUTES}分以内に自動で再開されます（手動で再開するなら、docker compose run --rm --no-deps -T admin admin convert resume）。"
    DRAIN_PLACED=0
  fi
  step_done
fi

# --- 全録のチューナー別のmirakcの形への移行（選んだときだけ） ---------------------------------
# 全録の形の設定（mirakc.timeshift_layout）は、db-migrateのあとで読む（マイグレーションが今の環境をsingleにする）

MIGRATE=0
if [ "$ROLLBACK" -eq 0 ] && [ -n "$A_CID" ]; then
  LAYOUT_STATUS=$(mirune_admin mirakc migrate --step status 2>/dev/null || true)
  LAYOUT_SETTING=$(printf '%s\n' "$LAYOUT_STATUS" | sed -n 's/^setting=//p' | head -n 1)
  if [ "$LAYOUT_SETTING" = single ]; then
    if [ "$MIGRATE_REQUESTED" -eq 1 ]; then
      MIGRATE=1
    elif [ "$A_DECISION" = recreate ] && [ "$INCLUDE_RECORDING" -eq 0 ]; then
      step recording-recreate '全録のチューナーごとの形への移行（選択できます）'
      say '全録を再作成するため、あわせて、全録をチューナーごとの形に移せます。'
      say '移すと、このあと設定を変更しても、変更したチューナーの局のみが中断するようになります。'
      say '移すための中断は、この再作成の1回のみです（すべての局が数秒から約85秒）。移す場合は、yesと入力してください。'
      printf '全録をチューナーごとの形に移しますか？ [yes/no] '
      answer=''
      read -r answer || answer=''
      if [ "$answer" = 'yes' ]; then
        MIGRATE=1
      else
        say '移しません。あとで移すときは、--migrate-timeshiftを指定して実行してください。'
      fi
      step_done
    else
      say '全録は、まだチューナーごとの形ではありません。移すときは、--migrate-timeshiftを指定して実行してください。'
    fi
  elif [ "$MIGRATE_REQUESTED" -eq 1 ]; then
    if [ "$LAYOUT_SETTING" = shards ]; then
      say '全録はすでにチューナーごとの形です。移行はしません。'
    else
      warn '全録の形の読み取りに失敗したため、チューナーごとの形への移行はしません。'
    fi
  fi
elif [ "$MIGRATE_REQUESTED" -eq 1 ]; then
  say 'mirakc-aのコンテナがないため、移行はしません（新しく作成する全録は、初めからチューナーごとの形で動作します）。'
fi
if [ "$MIGRATE" -eq 1 ]; then
  A_DECISION=recreate
fi

# --- 全録の作り直し（許可されたときだけ） -----------------------------------

MIGRATED=0
if [ "$A_DECISION" = recreate ]; then
  if [ "$MIGRATE" -eq 1 ]; then
    step recording-recreate '全録（mirakc-a）の再作成と、チューナーごとの形への移行（録画が中断します）'
    say 'すべての局の録画が1回、数秒から約85秒中断します。'
    # チューナー別のmirakcの形の設定と移行の印を置く。動いている古い全録は使わず、作り直した全録が起動のときにチューナー別のmirakcの形に移る
    mirune_admin mirakc migrate --step prepare || die 'チューナーごとの全録の設定を作成できなかったため、全録は再作成せずに中止しました（録画は中断していません）。'
  else
    step recording-recreate '全録（mirakc-a）の再作成（録画が中断します）'
  fi
  # 動いている全録があるときだけ、途切れる原因の印を置く（未作成なら途切れない）
  [ -z "$A_CID" ] || place_update_mark
  if [ "$MIGRATE" -eq 1 ]; then
    # 変更がなくても作り直す（作り直さないと、移行の印を見る新しいentrypointが起動しない）
    compose_all up -d --no-deps --force-recreate --wait --wait-timeout 300 mirakc-a
  else
    compose_all up -d --no-deps --wait --wait-timeout 300 mirakc-a
  fi
  A_RECREATED=1
  record_files_baseline "$STATE_DIR" "$MIRAKC_IMAGE_DIR" || warn 'deploy/mirakc/ の内容を記録できませんでした。'
  if [ -n "$BUILT_FP" ]; then
    record_image_baseline "$STATE_DIR" "$BUILT_FP"
  else
    warn 'イメージの中身を記録できませんでした。次の更新で、イメージの変更を判定できない場合があります。'
  fi
  if [ "$MIGRATE" -eq 1 ]; then
    if mirune_admin mirakc migrate --step commit; then
      MIGRATED=1
      say '全録をチューナーごとの形に移しました。'
    else
      warn '全録をチューナーごとの形に移せませんでした。全録は前の形のまま動作しています（docker compose --profile "*" logs mirakc-aで原因を確認してください）。'
    fi
  fi
  step_done
fi

# 全録（mirakc-a）の設定も、新しいバージョンで中身が変わることがある（局の確かめのコマンドを変えたなど）。設定の保存がないと
# 古い設定のまま動き続けるので、作り直して、反映中の設定と違うときだけ、次のメンテナンス時刻に反映する版を作る
# （反映すると録画が途切れるため、今すぐは反映しない。設定の画面の「反映の記録」に出る）。mirakc-aはprofileの中なので、
# has_serviceではなく、コンテナがあるかで見る。
# 全録を作り直したあとに行う（作り直す前は、動いているのが古いイメージで、新しい受信の方法を持たないため。
# 作り直しを断ったときは、古いイメージのままなので、新しい受信の方法の設定は作らず、警告を出す）。
# 復元では行わない（全録には触れない。全録の設定は、次に全録の設定を保存したときか、次の更新で確認する）
if [ "$ROLLBACK" -eq 0 ] && [ -n "$A_CID" ]; then
  step config-a '全録の設定の確認（変更されたときは、次のメンテナンス時刻に反映します）'
  if [ "$BEFORE_SETUP" -eq 1 ]; then
    say '  情報    全録の設定の確認は、初期設定の前のためスキップしました。'
  else
    rc=0
    mirune_admin mirakc generate --target a --at-maintenance || rc=$?
    if [ "$rc" -eq "$EXIT_IMAGE_OUTDATED" ]; then
      # 動いている全録のイメージは、新しい受信の方法（mirune-tune）をまだ持たない。反映すると受信できなくなるので、設定は作っていない
      warn '全録は、新しい受信の方法に切り替えていません（動作している全録のイメージが対応していないため、設定は反映していません。録画は現在の設定のまま継続しています）。全録を再作成すると切り替わります。あとで再作成するときは、--include-recordingを指定して実行してください。'
    elif [ "$rc" -ne 0 ]; then
      warn '全録の設定を確認できませんでした。全録は現在の設定のまま動作しています。設定の画面の「全録」で再度保存すると、新しい設定を作成できます。'
    fi
  fi
  step_done
fi

# --- 確認 ------------------------------------------------------------------

step verify '確認'
NEW_CID=$(find_a_container)
if [ "$A_DECISION" = recreate ]; then
  say "mirakc-aを再作成しました（コンテナID $(short_id "$A_CID") → $(short_id "$NEW_CID")）。"
elif [ -n "$A_CID" ] && [ "$NEW_CID" = "$A_CID" ]; then
  say "mirakc-aのコンテナIDは変更されていません（$(short_id "$A_CID")）。録画は中断していません。"
elif [ -z "$A_CID" ] && [ -z "$NEW_CID" ]; then
  say 'mirakc-aは作成されていません。'
else
  warn "mirakc-aが意図せず再作成されました（コンテナID $(short_id "$A_CID") → $(short_id "$NEW_CID")）。この間、録画が中断しています。docker composeを全体に対して実行していないか確認してください。"
fi

if [ -n "$NEW_CID" ]; then
  running=$(docker inspect --format '{{.State.Running}}' "$NEW_CID" 2>/dev/null </dev/null || true)
  [ "$running" = 'true' ] || warn 'mirakc-aのコンテナが動作していません。'

  # 作り直した直後は、録画が戻るまで待つ
  waited=0
  limit=0
  [ "$A_DECISION" != recreate ] || limit=$RECOVER_WAIT
  while :; do
    body=$(timeshift_body "$NEW_CID")
    summary=''
    [ -z "$body" ] || summary=$(printf '%s' "$body" | timeshift_summary)
    rec=${summary% *}
    total=${summary#* }
    if [ -n "$summary" ] && [ "$total" -gt 0 ] && [ "$rec" -eq "$total" ]; then break; fi
    [ "$waited" -lt "$limit" ] || break
    sleep 3
    waited=$((waited + 3))
  done
  # 録画中でない局があるときは、放送休止（番組情報に番組がない時間帯）で止まっているだけかを、管理コマンドで調べる。
  # 休止中は流れてくるデータが少なく、録画が毎分のように受け直される。休止の局は警告にしない（調べられなければ警告する）
  resting=0
  stopped_names=''
  resting_names=''
  if [ -n "$summary" ] && [ "$total" -gt 0 ] && [ "$rec" -lt "$total" ]; then
    judged=$(printf '%s' "$body" | mirune_admin_stdin timeshift check 2>/dev/null || true)
    if first=$(printf '%s\n' "$judged" | sed -n 1p) && break_summary_valid "$first"; then
      resting=${first##* }
      stopped_names=$(printf '%s\n' "$judged" | sed -n 2p)
      resting_names=$(printf '%s\n' "$judged" | sed -n 3p)
    fi
  fi
  if [ "$BEFORE_SETUP" -eq 1 ] && { [ -z "$summary" ] || [ "$total" -eq 0 ]; }; then
    say '  情報    全録の状態の確認は、初期設定の前のためスキップしました。'
  elif [ -z "$summary" ]; then
    warn "全録の状態の読み取りに失敗しました（全録のコンテナの中の/api/timeshift）。録画が継続しているか確認してください。"
  elif [ "$total" -eq 0 ]; then
    warn '全録の局が1つも登録されていません（設定がまだ反映されていない可能性があります）。'
  elif [ "$rec" -eq "$total" ]; then
    say "全録：${total}局すべてが録画中です。"
  elif [ "$resting" -gt 0 ] && [ $((rec + resting)) -eq "$total" ]; then
    say "全録：${total}局のうち${rec}局が録画中です。${resting_names:-${resting}局}は放送休止のため停止しています（休止が明ければ録画が再開します）。"
  elif [ "$resting" -gt 0 ]; then
    warn "全録：${total}局のうち${rec}局のみが録画中です（放送休止の${resting}局を除く）。${stopped_names:-停止している局}の録画が継続しているか確認してください。"
  else
    warn "全録：${total}局のうち${rec}局のみが録画中です。録画が継続しているか確認してください。"
  fi
fi
step_done

# --- 復元の記録を使用済みにする（--rollback。復元の復元は行わない） ---------------------------------

if [ "$ROLLBACK" -eq 1 ]; then
  { printf 'rolled_back_at=%s\n' "$(date +%s)" >>"$ROLLBACK_RECORD"; } 2>/dev/null || warn '復元の記録を更新できませんでした。'
  # 失敗した更新の記録は、1つ前の記録として残す（次の更新が、新しい記録を作る）
  if [ "$ROLLBACK_RECORD" = "$PREV_RELEASE_NEW" ]; then mv -f "$PREV_RELEASE_NEW" "$PREV_RELEASE_FILE" 2>/dev/null || true; fi
  publish_rollback_state ''
fi

# --- 古いイメージとビルドの作り置きの片づけ（全部のコンテナが動いたのを確かめたあと） -----------

if [ "$ROLLBACK" -eq 0 ]; then
  record_previous_images
  prev_release_commit
  # バージョンの変わらない更新（全録のみの再作成など）は1つ前の記録を残すので、控えのタグをその記録のイメージに戻す
  sync_prev_tags
fi
step cleanup '古いイメージとビルドキャッシュの整理'
if [ "$ROLLBACK" -eq 1 ]; then
  # 新しいバージョンのイメージも残す（次の更新で整理する）
  say '元のバージョンに復元したため、整理しません（次の更新で整理します）。'
elif [ "$KEEP_IMAGES" -eq 1 ]; then
  say '--keep-imagesが指定されているため、整理しません。'
elif ! all_services_running; then
  say '動作していないコンテナがあるため、整理しません（原因を修正してから、もう一度更新を実行してください）。'
else
  cleanup_docker || say '注意：整理の途中で失敗しました（更新は完了しています）。'
fi
step_done

# インストーラーが残したバージョンの記録を、いまの値にする（持ち主を変えないよう、同じファイルに書く。失敗しても続ける）
INSTALL_STATE=${INSTALL_STATE_DIR:-$DEPLOY_DIR/.install-state}
if [ -n "$MIRUNE_APP_VERSION" ] && [ -d "$INSTALL_STATE" ]; then
  { printf '%s\n' "$MIRUNE_APP_VERSION" >"$INSTALL_STATE/version"; } 2>/dev/null ||
    say "注意：バージョンの記録（$INSTALL_STATE/version）を更新できませんでした（更新は完了しています）。"
fi

FINISHED=1
say ''
if [ "$B_DEFER" -eq 1 ]; then
  say '予約録画中のため、予約録画のソフトは置き換えませんでした。録画が完了してから、もう一度更新のコマンドを実行してください。'
  say ''
fi
if [ "$ROLLBACK" -eq 1 ]; then
  say "全録（mirakc-a）には触れていません。"
  if [ "$WARNINGS" -gt 0 ]; then
    say "元のバージョン（${MIRUNE_APP_VERSION:-不明}）への復元は完了しましたが、確認が必要な点が${WARNINGS}件あります（上の「警告」を確認してください）。"
    exit 2
  fi
  say "元のバージョン（${MIRUNE_APP_VERSION:-不明}）への復元が完了しました。"
  exit 0
fi
if [ "$WARNINGS" -gt 0 ]; then
  say "更新は完了しましたが、確認が必要な点が${WARNINGS}件あります（上の「警告」を確認してください）。"
  exit 2
fi
say '更新が完了しました。'
