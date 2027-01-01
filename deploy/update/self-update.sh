#!/bin/sh
# Miruneを新しいリリースに更新するコマンド。リリースを取得して照合し、ソースを置き換えてから、新しい木のupdate.shを実行する。
#   cd deploy && ./update/self-update.sh [--to vX.Y.Z] [--plan] [--include-recording] [--no-wait-convert] [--yes]
#   cd deploy && ./update/self-update.sh --rollback [--restore-database | --keep-database] [--no-wait-convert] [--yes]
# チューナーPCでは ./update/self-update.sh --tuner-pc。update.shの代わりに、新しい木のinstall/tuner-pc.shを実行する
# （docs/design/release-update.md §10）。取得元は <データの置き場>/release.env。
#
# 設計は docs/design/release-update.md §6.1、手順は docs/runbook/install.md の7.1。
#   1. 前提：deploy/の中で実行されていること。ほかの更新が動作していないこと（.update-state/lock をmkdirで取得する）
#   2. 対象：--toがなければ、.envのMIRUNE_RELEASE_*（なければdeploy/RELEASE）の取得元の最新のリリース。古いバージョンは拒否する。
#      release.jsonのminUpdateFromより今が古ければ、手順書を案内して停止する
#   3. 取得と照合：tar.gz・release.json・SHA256SUMSを .update-state/download/ に取得し、SHA-256を照合する
#   4. 更新の前の状態の記録：.update-state/previous-release.new（バージョン、ソースの位置。続きはupdate.shが書く）
#   5. ソースの置き換え：gitの木は該当のタグへcheckout（利用者の変更があれば中止）。成果物の木は控えを取ってから上書きする
#      （.env・compose.local.yml・.install-state・.update-stateなど、この環境の固有のものは消さない）
#   6. 新しい木のupdate.shを子として実行する。コンテナに触れる前に失敗したら、ソースを元に戻す
#   7. 終わり：控えを1世代のみ残す。rootで実行したときは、所有者をdeploy/の所有者に戻す
# --planは、取得と照合のあと、展開した新しい木のupdate.sh --planで見込みをJSONで出す（ソースもコンテナも置き換えない）。
# 全録（mirakc-a）の再作成は、update.shと同じく、--include-recordingか、端末でのyesの入力があるときのみ行う。
#
# 元のバージョンへの復元（docs/design/release-update.md §8.2）：
#   --rollback  復元の記録（.update-state/previous-release.new、なければ previous-release）の位置にソースを戻し、
#               今の木のupdate.shを一時の場所へ写して、update.sh --rollbackを実行する（記録のイメージに切り替えて本体を再作成）。
#               更新がマイグレーションを適用していたときは、データベースも更新の直前のバックアップから戻す（端末の確認の
#               入力で戻す。--restore-databaseで戻し、--keep-databaseで戻さない。--yesのみでは、予約や設定を黙って失わない
#               よう、どちらかの指定を求めて何も変更せずに停止する）。全録（mirakc-a）には触れない。復元できるのは1つ前のみ
#   自動の復元  コンテナに触れたあとで更新が失敗し、Miruneの画面（web）が5分以内に応答しないときのみ、自動で復元する
#               （データベースも）。ほかの失敗では自動で戻さない（画面か端末の--rollbackで戻す）。結果は .update-state/last-rollback

set -eu

# 実行中にこのファイル自体が置き換わっても読み続けられるよう、一時の場所へ写してから実行する
if [ "${MIRUNE_SELF_UPDATE_COPY-}" = '' ]; then
  _src_dir=$(cd "$(dirname "$0")" && pwd)
  _copy=$(mktemp -d)
  cp "$_src_dir/self-update.sh" "$_src_dir/lib.sh" "$_copy/"
  MIRUNE_SELF_UPDATE_COPY=$_copy
  DEPLOY_DIR=${DEPLOY_DIR:-$(cd "$_src_dir/.." && pwd)}
  export MIRUNE_SELF_UPDATE_COPY DEPLOY_DIR
  exec sh "$_copy/self-update.sh" "$@"
fi

SCRIPT_DIR=$MIRUNE_SELF_UPDATE_COPY
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"

DEPLOY_DIR=$(cd "$DEPLOY_DIR" && pwd)
REPO_DIR=$(cd "$DEPLOY_DIR/.." && pwd)
STATE_DIR=${UPDATE_STATE_DIR:-$DEPLOY_DIR/.update-state}
INSTALL_STATE=${INSTALL_STATE_DIR:-$DEPLOY_DIR/.install-state}
ENV_FILE=$DEPLOY_DIR/.env
LOCK_DIR=$STATE_DIR/lock
DOWNLOAD_DIR=$STATE_DIR/download
PREV_RELEASE_NEW=$STATE_DIR/previous-release.new
PREV_RELEASE_FILE=$STATE_DIR/previous-release
LAST_ROLLBACK=$STATE_DIR/last-rollback
# 成果物の木の置き換えで残す、この環境の固有のもの
KEEP_PATHS='deploy/.env deploy/compose.local.yml deploy/tuner-pc/compose.local.yml deploy/tuner-pc/.env deploy/.install-state deploy/.update-state'
# 自動の復元の前に、Miruneの画面（web）の応答を待機する秒数と間隔
WEB_WAIT=${UPDATE_WEB_WAIT:-300}
WEB_POLL=${UPDATE_WEB_POLL:-5}
PROJECT_NAME=${COMPOSE_PROJECT_NAME:-mirune}

TARGET_TAG=''
PLAN_ONLY=0
ASSUME_YES=0
INCLUDE_RECORDING=0
WAIT_CONVERT=1
CONVERT_TIMEOUT=''
TUNER_PC=0
ROLLBACK=0
# 復元でデータベースを戻すか（ask：必要なら確認する、restore：戻す、keep：戻さない）
DB_MODE=ask

usage() {
  cat <<'USAGE'
使用方法：./update/self-update.sh [オプション]

  新しいリリースを取得して照合し、ソースを置き換えてから、更新コマンド（update.sh）を実行します。
  全録（mirakc-a）は、変更があるときのみ、確認を取ったうえで再作成します（update.shと同じ）。

オプション：
  --to vX.Y.Z              更新先のバージョン（省略時は最新のリリース）。--versionも同じ
  --plan                   取得と照合のあと、見込みをJSONで出力します（ソースもコンテナも置き換えません）
  --include-recording      全録に変更があれば、確認なしで再作成します（録画が中断します）
  --no-wait-convert        workerを置き換えるとき、変換中の番組の完了を待機しません
  --convert-timeout分     変換中の番組の完了を待機する上限（update.shへ渡します）
  --yes                    更新を開始する前の確認を省略します（全録の再作成の確認は省略しません）
  --tuner-pc               このチューナーPCを更新します（install/tuner-pc.shを実行します。受信を中断する前に確認します）。
                           Proxmoxで用意した場合は、ホストで実行します
  --rollback               1つ前のバージョンに復元します（全録は中断しません）
  --restore-database       --rollbackで、データベースも更新の直前のバックアップから復元します
  --keep-database          --rollbackで、データベースは復元しません
  -h, --help               この説明を表示します

取得元は deploy/.env のMIRUNE_RELEASE_PROVIDER・MIRUNE_RELEASE_REPO・MIRUNE_RELEASE_BASE_URL・MIRUNE_RELEASE_TOKEN
（なければ deploy/RELEASE）です。

終了コード：0=完了、1=失敗（途中で中止）、2=完了したが確認が必要な点がある
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --to | --version)
      [ "$#" -ge 2 ] || { echo "エラー：$1には値が必要です。" >&2; exit 1; }
      TARGET_TAG=$2
      shift 2
      ;;
    --plan) PLAN_ONLY=1; shift ;;
    --tuner-pc) TUNER_PC=1; shift ;;
    --rollback) ROLLBACK=1; shift ;;
    --restore-database) DB_MODE=restore; shift ;;
    --keep-database) DB_MODE=keep; shift ;;
    --yes) ASSUME_YES=1; shift ;;
    --include-recording) INCLUDE_RECORDING=1; shift ;;
    --no-wait-convert) WAIT_CONVERT=0; shift ;;
    --convert-timeout)
      [ "$#" -ge 2 ] || { echo 'エラー：--convert-timeoutには分の値が必要です。' >&2; exit 1; }
      CONVERT_TIMEOUT=$2
      shift 2
      ;;
    -h | --help) usage; exit 0 ;;
    *) echo "エラー：知らないオプションです：$1" >&2; usage >&2; exit 1 ;;
  esac
done

if [ "$TUNER_PC" -eq 1 ]; then
  if [ "$PLAN_ONLY" -eq 1 ] || [ "$INCLUDE_RECORDING" -eq 1 ] || [ "$WAIT_CONVERT" -eq 0 ] || [ -n "$CONVERT_TIMEOUT" ] ||
    [ "$ROLLBACK" -eq 1 ] || [ "$DB_MODE" != ask ]; then
    echo 'エラー：--tuner-pcと、録画サーバーの更新のオプションは、一緒に指定できません。' >&2
    exit 1
  fi
  [ ! -f "$ENV_FILE" ] || { echo 'エラー：このマシンには録画サーバー一式があります。--tuner-pcを付けずに実行してください。' >&2; exit 1; }
  TUNER_DATA_DIR=${MIRUNE_TUNER_DATA_DIR:-/var/lib/mirune-tuner}
  [ -d "$TUNER_DATA_DIR" ] || { echo "エラー：このマシンには、チューナーPCの用意がありません（${TUNER_DATA_DIR}がありません）。" >&2; exit 1; }
  ENV_FILE=$TUNER_DATA_DIR/release.env
  # 取得元の記録はトークンを含むことがある。644で作成された記録は、持ち主が実行したときにここで600にする
  # （持ち主の付け替えは、最後に流すインストーラーが行う。docs/design/release-update.md §10）
  if [ -f "$ENV_FILE" ] && [ -O "$ENV_FILE" ]; then chmod 600 "$ENV_FILE" 2>/dev/null || true; fi
fi

if [ "$ROLLBACK" -eq 1 ] && { [ "$PLAN_ONLY" -eq 1 ] || [ -n "$TARGET_TAG" ] || [ "$INCLUDE_RECORDING" -eq 1 ]; }; then
  echo 'エラー：--rollbackは、--plan・--to・--include-recordingと同時に指定できません（復元では全録に触れません）。' >&2
  exit 1
fi
if [ "$ROLLBACK" -eq 0 ] && [ "$DB_MODE" != ask ]; then
  echo 'エラー：--restore-database・--keep-databaseは、--rollbackと同時に指定してください。' >&2
  exit 1
fi
# --planでは、見込みのJSONのみを標準出力に出す（ほかの表示は標準エラーへ）
if [ "$PLAN_ONLY" -eq 1 ]; then exec 8>&1 1>&2; fi

# --- 進み具合と終わり ---------------------------------------------------------

CURRENT_KEY=start
LOCKED=0
WORK=''
PROGRESS_FD=${UPDATE_PROGRESS_FD-}
case "$PROGRESS_FD" in
  '' | *[!0-9]*) PROGRESS_FD='' ;;
esac

progress() {
  [ -n "$PROGRESS_FD" ] || return 0
  _pj=$(printf '{"step":"%s","state":"%s","label":%s}' "$CURRENT_KEY" "$1" "$(json_string "$2")")
  { printf '%s\n' "$_pj" >&"$PROGRESS_FD"; } 2>/dev/null || true
}

# $1=固定の鍵（lock・fetch・checksum・source・update・source-restore） $2=表示の文
step() {
  CURRENT_KEY=$1
  say ''
  say "== $2"
  progress running "$2"
}

warn() {
  printf '警告：%s\n' "$*"
  WARNINGS=$((WARNINGS + 1))
  progress warning "$*"
}

die() {
  printf 'エラー：%s\n' "$*" >&2
  progress failed "$*"
  exit 1
}

on_exit() {
  rc=$?
  [ -z "$WORK" ] || rm -rf "$WORK"
  rm -rf "$MIRUNE_SELF_UPDATE_COPY"
  if [ "$LOCKED" -eq 1 ]; then rm -rf "$LOCK_DIR"; fi
  restore_owner
  [ -z "$OWNER_FIX_LIST" ] || rm -f "$OWNER_FIX_LIST"
  if [ -n "$PROGRESS_FD" ]; then
    case "$rc" in 0) _ps=done ;; 2) _ps=warning ;; *) _ps=failed ;; esac
    { printf '{"step":"end","state":"%s","code":%s,"lastStep":"%s"}\n' "$_ps" "$rc" "$CURRENT_KEY" >&"$PROGRESS_FD"; } 2>/dev/null || true
  fi
}
trap on_exit EXIT
trap 'exit 130' INT TERM HUP

# rootで実行したとき（画面からの更新）、.update-stateと、置き換えたソースの所有者を、deploy/の所有者に戻す。
# 置き換えたソースは、owner_fix_addで加えたパスと、そこまでのディレクトリ（展開で新しく作られたものを含む）
OWNER_FIX_LIST=''
restore_owner() {
  [ "$(id -u 2>/dev/null || echo 0)" = 0 ] || return 0
  _owner=$(dir_owner "$DEPLOY_DIR")
  case "$_owner" in '' | 0:* | :*) return 0 ;; esac
  [ ! -d "$STATE_DIR" ] || chown -R "$_owner" "$STATE_DIR" 2>/dev/null || true
  [ ! -d "$INSTALL_STATE" ] || chown -R "$_owner" "$INSTALL_STATE" 2>/dev/null || true
  [ -z "$OWNER_FIX_LIST" ] || chown_listed_paths "$_owner" "$REPO_DIR" "$OWNER_FIX_LIST"
}

# $1=REPO_DIRからの相対パスの一覧（1行に1つ）。rootで展開したソースとして、終わりに所有者を戻す対象に加える
owner_fix_add() {
  [ "$(id -u 2>/dev/null || echo 0)" = 0 ] || return 0
  [ -n "$OWNER_FIX_LIST" ] || OWNER_FIX_LIST=$(mktemp) || { OWNER_FIX_LIST=''; return 0; }
  cat "$1" >>"$OWNER_FIX_LIST" 2>/dev/null || true
}

# --- 前提 ----------------------------------------------------------------------

step lock '前提の確認'
[ -f "$DEPLOY_DIR/compose.yml" ] && [ -f "$DEPLOY_DIR/update/update.sh" ] ||
  die "deployディレクトリで実行してください（compose.ymlとupdate/update.shが見つかりません：$DEPLOY_DIR）。"
for _cmd in curl tar; do
  command -v "$_cmd" >/dev/null 2>&1 || die "${_cmd}コマンドが見つかりません。"
done
mkdir -p "$STATE_DIR" || die "状態のディレクトリを作成できません：$STATE_DIR"
chmod 700 "$STATE_DIR" 2>/dev/null || true

# $1=pidの書かれたファイル。そのpidのプロセスが動作していれば成功
pid_alive() {
  _pid=$(head -n 1 "$1" 2>/dev/null || true)
  case "$_pid" in '' | *[!0-9]*) return 1 ;; esac
  kill -0 "$_pid" 2>/dev/null
}

if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  if pid_alive "$LOCK_DIR/pid"; then
    die "ほかの更新が実行中です（pid $(head -n 1 "$LOCK_DIR/pid")）。完了してから、もう一度実行してください。"
  fi
  # 前回の実行が途中で停止して残った印。動作しているプロセスがないので、引き継ぐ
  rm -rf "$LOCK_DIR"
  mkdir "$LOCK_DIR" 2>/dev/null || die 'ほかの更新が実行中です。完了してから、もう一度実行してください。'
fi
LOCKED=1
printf '%s\n' "$$" >"$LOCK_DIR/pid"
if [ -f "$STATE_DIR/running" ] && pid_alive "$STATE_DIR/running"; then
  die "更新コマンド（update.sh）が実行中です（pid $(head -n 1 "$STATE_DIR/running")）。完了してから、もう一度実行してください。"
fi

# ソースの形：gitの木（.gitがある）か、リリースの成果物から入れた木（deploy/RELEASEがある）
if [ -e "$REPO_DIR/.git" ]; then
  SOURCE_KIND=git
  command -v git >/dev/null 2>&1 || die 'gitコマンドが見つかりません。'
elif [ -f "$DEPLOY_DIR/RELEASE" ]; then
  SOURCE_KIND=release
else
  die 'このソースは、gitの木でもリリースの成果物でもありません（deploy/RELEASEがありません）。最初の1回のみ、手順書（docs/runbook/install-windows.md の7.1）の手順で新しいリリースを展開してから、もう一度実行してください。'
fi

CURRENT_FULL=$(app_version "$REPO_DIR" || true)
[ -n "$CURRENT_FULL" ] || die '現在のバージョンを読み取れません（package.json）。'
CURRENT=${CURRENT_FULL%%-*}
case "$CURRENT" in
  *.*.*) ;;
  *) die "現在のバージョンの形が不正です：$CURRENT_FULL" ;;
esac
say "現在のバージョン：$CURRENT_FULL"

# 前回の自動の復元の結果は、この実行の結果と取り違えないよう消す（見込みでは消さない）
[ "$PLAN_ONLY" -eq 1 ] || rm -f "$LAST_ROLLBACK"

# --- 元のバージョンへの復元（docs/design/release-update.md §8.2） ----------------------------------

# 端末でない環境で、gitの取得や操作が入力を待って停止しないように
GIT_TERMINAL_PROMPT=0
export GIT_TERMINAL_PROMPT

# rootで実行したとき、gitの操作は木の所有者として行う（利用者の鍵と設定で取得し、所有者を変えない）
as_owner() {
  if [ "$(id -u 2>/dev/null || echo 0)" = 0 ]; then
    _o=$(ls -ld "$REPO_DIR" | awk '{ print $3 }')
    if [ -n "$_o" ] && [ "$_o" != root ]; then
      command -v runuser >/dev/null 2>&1 || die 'runuserコマンドが見つかりません。'
      runuser -u "$_o" -- "$@"
      return $?
    fi
  fi
  "$@"
}
git_owner() { as_owner git -C "$REPO_DIR" "$@"; }

# 復元に使用する記録。失敗した更新の記録（previous-release.new）があればそれ、なければ1つ前の更新の記録
rollback_record() {
  if [ -f "$PREV_RELEASE_NEW" ]; then
    printf '%s\n' "$PREV_RELEASE_NEW"
  elif [ -f "$PREV_RELEASE_FILE" ]; then
    printf '%s\n' "$PREV_RELEASE_FILE"
  else
    return 1
  fi
}

# $1=記録。ソースを記録の位置に戻す。gitの木は記録のコミット（とブランチ）、成果物の木は控えのtar.gz
restore_source_from_record() {
  _src=$(record_value "$1" source)
  case "$_src" in
    git:?*)
      [ -e "$REPO_DIR/.git" ] || { say 'gitの木ではないため、記録の位置に戻せません。'; return 1; }
      _commit=${_src#git:}
      printf '%s\n' "$_commit" | grep -Eqx '[0-9a-f]{7,64}' || { say "記録のコミットの形が不正です：$_commit"; return 1; }
      if [ -n "$(repo_git "$REPO_DIR" status --porcelain || echo x)" ]; then
        repo_git "$REPO_DIR" status --porcelain | head -n 10 | sed 's/^/  /' || true
        say 'ソースに変更があるため、元の位置に戻せません（git status で確認できます）。'
        return 1
      fi
      git_owner -c advice.detachedHead=false checkout --quiet --detach "$_commit" || return 1
      _branch=$(record_value "$1" source_branch)
      if [ -n "$_branch" ] && [ "$(repo_git "$REPO_DIR" rev-parse --verify -q "refs/heads/$_branch" || true)" = "$_commit" ]; then
        git_owner checkout --quiet "$_branch" || true
      fi
      ;;
    tar:?*)
      _tar=${_src#tar:}
      case "$_tar" in
        "$STATE_DIR"/source-*.tar.gz) ;;
        *) say "記録のソースの控えの場所が不正です：$_tar"; return 1 ;;
      esac
      [ -f "$_tar" ] || { say "ソースの控えがありません：$_tar"; return 1; }
      _list=$(mktemp)
      tar -tzf "$_tar" | sed -e 's|^\./||' -e '/\/$/d' -e '/^$/d' -e '/^\.$/d' | LC_ALL=C sort >"$_list" || { rm -f "$_list"; return 1; }
      if grep -Eq '(^|/)\.\.(/|$)|^/' "$_list"; then rm -f "$_list"; say 'ソースの控えの中身の形が不正です。'; return 1; fi
      # 今のリリースにあって控えにないファイル（新しいバージョンで追加されたもの）を削除する
      if [ -f "$INSTALL_STATE/release-files" ]; then
        LC_ALL=C comm -23 "$INSTALL_STATE/release-files" "$_list" | while IFS= read -r _f; do
          case "$_f" in '' | /* | ../* | */../*) continue ;; esac
          _keep=0
          for _p in $KEEP_PATHS; do case "$_f" in "$_p" | "$_p"/*) _keep=1 ;; esac; done
          [ "$_keep" -eq 1 ] || rm -f "${REPO_DIR:?}/$_f"
        done
      fi
      owner_fix_add "$_list"
      tar --no-same-owner -xzf "$_tar" -C "$REPO_DIR" || { rm -f "$_list"; return 1; }
      rm -f "$_list"
      # 前のリリースのファイルの一覧（次の更新が、消えたファイルの削除に使う）
      _files=$(record_value "$1" release_files)
      mkdir -p "$INSTALL_STATE"
      if [ -n "$_files" ] && [ -f "$_files" ]; then cp "$_files" "$INSTALL_STATE/release-files"; else rm -f "$INSTALL_STATE/release-files"; fi
      ;;
    *)
      say '記録に、元のソースの位置がありません（update.shのみで更新した環境は、ソースを手動で戻してください）。'
      return 1
      ;;
  esac
}

# $1=自動か（1か0） $2=終了コード $3=元のバージョン $4=データベースを戻したか
write_last_rollback() {
  { printf 'auto=%s\ncode=%s\nversion=%s\ndatabase_restored=%s\n' "$1" "$2" "$3" "$4" >"$LAST_ROLLBACK"; } 2>/dev/null || true
}

# --- 復元の前のソースの控え（復元がコンテナに触れる前に失敗したら、今のバージョンに戻す。docs/design/release-update.md §8.2の2） -------------
ROLLBACK_UNDO_TAR=''
ROLLBACK_UNDO_FILES=''
ROLLBACK_UNDO_COMMIT=''
ROLLBACK_UNDO_BRANCH=''
ROLLBACK_UNDO_VERSION=''

# $1=作業の置き場。ソースを記録の位置に戻す前に、今のソースの位置を控える。gitの木はコミットとブランチ、成果物の木は
# 更新のときの控え（source-<版>.tar.gz）と同じ方式のtar.gz（rollback-undo-source.tar.gz）と、今のリリースのファイルの一覧。
# 控えられなければ失敗
save_source_for_undo() {
  # 自動の復元では、今の木は更新先のバージョン（CURRENT_FULLは更新の前のバージョン）なので、木から読む
  ROLLBACK_UNDO_VERSION=$(app_version "$REPO_DIR" || true)
  ROLLBACK_UNDO_VERSION=${ROLLBACK_UNDO_VERSION:-$CURRENT_FULL}
  if [ -e "$REPO_DIR/.git" ]; then
    ROLLBACK_UNDO_COMMIT=$(repo_git "$REPO_DIR" rev-parse --verify HEAD) || return 1
    ROLLBACK_UNDO_BRANCH=$(repo_git "$REPO_DIR" symbolic-ref -q --short HEAD || true)
    return 0
  fi
  # 更新の控え（source-<版>.tar.gz。復元の記録が指す）と名前が重ならないようにする
  ROLLBACK_UNDO_TAR=$STATE_DIR/rollback-undo-source.tar.gz
  _excl=''
  for _p in $KEEP_PATHS; do _excl="$_excl --exclude=./$_p"; done
  # shellcheck disable=SC2086 # 除外のパスは空白を含まない
  if ! tar -czf "$ROLLBACK_UNDO_TAR.tmp" $_excl --exclude=.env -C "$REPO_DIR" .; then
    rm -f "$ROLLBACK_UNDO_TAR.tmp"
    ROLLBACK_UNDO_TAR=''
    return 1
  fi
  mv -f "$ROLLBACK_UNDO_TAR.tmp" "$ROLLBACK_UNDO_TAR"
  ROLLBACK_UNDO_FILES=$1/release-files.current
  if [ -f "$INSTALL_STATE/release-files" ]; then
    cp "$INSTALL_STATE/release-files" "$ROLLBACK_UNDO_FILES" || return 1
  else
    rm -f "$ROLLBACK_UNDO_FILES"
  fi
}

# $1=復元の記録。ソースを、save_source_for_undoで控えた位置（復元の前のバージョン）に戻す
undo_source_restore() {
  if [ -n "$ROLLBACK_UNDO_COMMIT" ]; then
    git_owner -c advice.detachedHead=false checkout --quiet --detach "$ROLLBACK_UNDO_COMMIT" || return 1
    if [ -n "$ROLLBACK_UNDO_BRANCH" ] &&
      [ "$(repo_git "$REPO_DIR" rev-parse --verify -q "refs/heads/$ROLLBACK_UNDO_BRANCH" || true)" = "$ROLLBACK_UNDO_COMMIT" ]; then
      git_owner checkout --quiet "$ROLLBACK_UNDO_BRANCH" || true
    fi
    return 0
  fi
  [ -n "$ROLLBACK_UNDO_TAR" ] && [ -f "$ROLLBACK_UNDO_TAR" ] || return 1
  _ul=$(mktemp)
  tar -tzf "$ROLLBACK_UNDO_TAR" | sed -e 's|^\./||' -e '/\/$/d' -e '/^$/d' -e '/^\.$/d' | LC_ALL=C sort >"$_ul" || { rm -f "$_ul"; return 1; }
  # 戻した先（元のバージョン）の控えにあって、今のバージョンの控えにないファイルを削除する
  _ut=$(record_value "$1" source)
  _ut=${_ut#tar:}
  _uo=$(mktemp)
  if [ -f "$_ut" ] && tar -tzf "$_ut" | sed -e 's|^\./||' -e '/\/$/d' -e '/^$/d' -e '/^\.$/d' | LC_ALL=C sort >"$_uo"; then
    LC_ALL=C comm -23 "$_uo" "$_ul" | while IFS= read -r _f; do
      case "$_f" in '' | /* | ../* | */../*) continue ;; esac
      _keep=0
      for _p in $KEEP_PATHS; do case "$_f" in "$_p" | "$_p"/*) _keep=1 ;; esac; done
      [ "$_keep" -eq 1 ] || rm -f "${REPO_DIR:?}/$_f"
    done
  fi
  owner_fix_add "$_ul"
  rm -f "$_ul" "$_uo"
  tar --no-same-owner -xzf "$ROLLBACK_UNDO_TAR" -C "$REPO_DIR" || return 1
  mkdir -p "$INSTALL_STATE"
  if [ -n "$ROLLBACK_UNDO_FILES" ] && [ -f "$ROLLBACK_UNDO_FILES" ]; then
    cp "$ROLLBACK_UNDO_FILES" "$INSTALL_STATE/release-files" || return 1
  else
    rm -f "$INSTALL_STATE/release-files"
  fi
}

# $1=復元の記録 $2=理由の文（「〜ため」の前）。ソースを今のバージョンに戻し、結果を表示する。戻せたら成功
undo_rollback_source() {
  CURRENT_KEY=source-restore
  say ''
  say "== ソースを今のバージョン（${ROLLBACK_UNDO_VERSION}）に戻す"
  progress running 'ソースを今のバージョンに戻す'
  if undo_source_restore "$1"; then
    [ -z "$ROLLBACK_UNDO_TAR" ] || rm -f "$ROLLBACK_UNDO_TAR"
    say "$2ため、復元を中止しました。ソースは今のバージョン（${ROLLBACK_UNDO_VERSION}）の位置に戻してあります（何も変更していません）。"
    return 0
  fi
  say "ソースを今のバージョン（${ROLLBACK_UNDO_VERSION}）に戻せませんでした。今のソースは元のバージョン（$(record_value "$1" version)）の位置です。${ROLLBACK_UNDO_TAR:+今のバージョンのソースの控え：$ROLLBACK_UNDO_TAR。}手順書（docs/runbook/install.md の7.1）に従って確認してください。"
  return 1
}

# $1=記録 $2=データベースを戻すか（1か0） $3=自動の復元なら1。ソースを戻してから、今の木のupdate.shで復元する。
# 元のバージョンのイメージが残っていなければ、何も変更せずに中止する。復元がコンテナに触れる前に失敗したら、ソースを
# 今のバージョンに戻す。終了コードを返し、結果を last-rollback に書く
run_rollback() {
  _rec=$1
  _rdb=$2
  # 下で位置引数をupdate.shの引数に置き換えるため、先に控える
  _auto=${3:-0}
  _prev=$(record_value "$_rec" version)
  # ソースに触れる前に、元のバージョンのイメージがすべて残っていることを確かめる（足りなければ、何も変更しない）
  _missing=$(record_missing_image "$_rec")
  if [ -n "$_missing" ]; then
    say "元のバージョンのイメージ（${_missing}）が残っていないため、復元できません（何も変更していません）。"
    write_last_rollback "$_auto" 1 "$_prev" 0
    return 1
  fi
  # 復元のupdate.shは、今の木のもの（--rollbackを知っている）。ソースを戻す前に、一時の場所へ写す
  _rbdir=$(mktemp -d)
  if ! cp "$DEPLOY_DIR/update/update.sh" "$DEPLOY_DIR/update/lib.sh" "$_rbdir/"; then
    rm -rf "${_rbdir:?}"
    say '更新コマンドを写せませんでした（何も変更していません）。'
    write_last_rollback "$_auto" 1 "$_prev" 0
    return 1
  fi
  if ! save_source_for_undo "$_rbdir"; then
    rm -rf "${_rbdir:?}"
    say '今のソースの控えを作成できなかったため、復元を中止しました（何も変更していません）。'
    write_last_rollback "$_auto" 1 "$_prev" 0
    return 1
  fi
  CURRENT_KEY=source-restore
  say ''
  say "== ソースを元のバージョン（${_prev:-不明}）に戻す"
  progress running 'ソースを元のバージョンに戻す'
  if ! restore_source_from_record "$_rec"; then
    undo_rollback_source "$_rec" 'ソースを元のバージョンに戻せなかった' || true
    rm -rf "${_rbdir:?}"
    write_last_rollback "$_auto" 1 "$_prev" 0
    return 1
  fi
  CURRENT_KEY=update
  say ''
  say '== 元のバージョンへの復元（update.sh --rollback）'
  progress running '元のバージョンへの復元'
  set -- --rollback --record "$_rec"
  [ "$_rdb" -eq 0 ] || set -- "$@" --restore-database
  # --no-wait-convert（画面の「変換中の番組の完了を待機せずに復元する」）は、復元のworkerの置き換えにも渡す
  [ "$WAIT_CONVERT" -eq 1 ] || set -- "$@" --no-wait-convert
  _rc=0
  rm -f "$STATE_DIR/last-rollback-result"
  MIRUNE_UPDATE_PARENT=self-update sh "$_rbdir/update.sh" "$@" </dev/null || _rc=$?
  _done_db=0
  if [ "$_rc" -eq 0 ] || [ "$_rc" -eq 2 ]; then
    _done_db=$_rdb
    # 復元が完了したので、今のバージョン（復元の前）のソースの控えは使用しない（復元の復元は行わない）
    [ -z "$ROLLBACK_UNDO_TAR" ] || rm -f "$ROLLBACK_UNDO_TAR"
  elif [ "$(sed -n 's/^changed=//p' "$STATE_DIR/last-rollback-result" 2>/dev/null | head -n 1)" = 0 ]; then
    # イメージのタグの付け替えより前（コンテナとデータベースに触れる前）に失敗した。動作しているのは今のバージョンのまま
    undo_rollback_source "$_rec" '復元を開始できなかった' || true
  else
    say "復元は途中で停止しました。ソースは元のバージョン（${_prev:-不明}）の位置です。"
  fi
  rm -rf "${_rbdir:?}"
  write_last_rollback "$_auto" "$_rc" "$_prev" "$_done_db"
  return "$_rc"
}

if [ "$ROLLBACK" -eq 1 ]; then
  step rollback '復元の記録の確認'
  RECORD=$(rollback_record) ||
    die '元のバージョンに復元するための記録がありません（復元できるのは、self-update.shで更新する前の1つ前のバージョンのみです）。'
  PREV=$(record_value "$RECORD" version)
  [ -z "$(record_value "$RECORD" rolled_back_at)" ] ||
    die "この記録（${PREV:-不明}）への復元は、すでに完了しています（復元できるのは1回のみです）。"
  case "$(record_value "$RECORD" source)" in
    git:?* | tar:?*) ;;
    *) die '記録に、元のソースの位置がありません（update.shのみで更新した環境は、手順書の手順で手動で戻してください）。' ;;
  esac
  [ -n "$(sed -n 's/^image=//p' "$RECORD" | head -n 1)" ] || die '記録に、元のバージョンのイメージがありません。'
  NEED_DB=0
  if record_needs_database "$RECORD"; then NEED_DB=1; fi
  RESTORE=0
  if [ "$NEED_DB" -eq 1 ]; then
    case "$DB_MODE" in
      restore) RESTORE=1 ;;
      keep) RESTORE=0 ;;
      *)
        # 確認を省略したとき（--yes）は、黙って予約や設定を失わないよう、どちらかの指定を求める（何も変更していない）
        if [ "$ASSUME_YES" -eq 1 ]; then
          die "この更新はデータベースを更新していたため、元のバージョン（${PREV:-不明}）に復元するときは、データベースも更新の直前の状態に復元するか（--restore-database。更新のあとに行った変更（予約、設定など）は失われます）、復元しないか（--keep-database）を指定してください。何も変更していません。"
        fi
        # 端末の確認では、表示したうえで yes の入力でデータベースも戻す（元のバージョンは新しい形のデータベースを知らないため）
        RESTORE=1
        ;;
    esac
    if [ "$RESTORE" -eq 1 ] && [ -z "$(record_value "$RECORD" backup)" ]; then
      die '更新の直前のデータベースのバックアップが記録にないため、データベースを復元できません。データベースを復元せずに戻すときは --keep-database を指定してください。'
    fi
  fi
  say "元のバージョン：${PREV:-不明}（現在：$CURRENT_FULL）"
  say '全録（mirakc-a）には触れません（録画は中断しません）。'
  if [ "$RESTORE" -eq 1 ]; then
    say "この更新はデータベースを更新していたため、データベースも更新の直前（$(record_value "$RECORD" backup)）の状態に復元します。"
    say '更新のあとに行った変更（予約、設定など）は失われます。録画したデータは削除されません。'
  elif [ "$NEED_DB" -eq 1 ]; then
    say 'データベースは復元しません（--keep-database）。'
  fi
  if [ "$ASSUME_YES" -eq 0 ]; then
    printf '%s に復元しますか？ [yes/no] ' "${PREV:-元のバージョン}"
    _answer=''
    read -r _answer || _answer=''
    [ "$_answer" = yes ] || { say '復元を中止しました（何も変更していません）。'; exit 0; }
  fi
  RC=0
  run_rollback "$RECORD" "$RESTORE" 0 || RC=$?
  if [ "$RC" -eq 0 ] || [ "$RC" -eq 2 ]; then
    say "元のバージョン（${PREV:-不明}）に復元しました。"
  else
    say '元のバージョンへの復元を完了できませんでした。上の表示を確認してください（手順書 docs/runbook/install.md の7.1）。'
  fi
  exit "$RC"
fi

# --- 取得元 --------------------------------------------------------------------

PROVIDER=$(dotenv_value "$ENV_FILE" MIRUNE_RELEASE_PROVIDER)
REPO=$(dotenv_value "$ENV_FILE" MIRUNE_RELEASE_REPO)
BASE_URL=$(dotenv_value "$ENV_FILE" MIRUNE_RELEASE_BASE_URL)
TOKEN=$(dotenv_value "$ENV_FILE" MIRUNE_RELEASE_TOKEN)
FROM_RELEASE_FILE=0
if ! dotenv_has "$ENV_FILE" MIRUNE_RELEASE_PROVIDER && [ -f "$DEPLOY_DIR/RELEASE" ]; then
  PROVIDER=$(sed -n 's/^provider=//p' "$DEPLOY_DIR/RELEASE" | head -n 1 | tr -d '\r')
  REPO=$(sed -n 's/^repo=//p' "$DEPLOY_DIR/RELEASE" | head -n 1 | tr -d '\r')
  BASE_URL=$(sed -n 's/^base_url=//p' "$DEPLOY_DIR/RELEASE" | head -n 1 | tr -d '\r')
  FROM_RELEASE_FILE=1
fi

# 取得元が未設定のgitの木では、インストーラーと同じく、originから推定した取得元を対話で確認してから.envに書く
# （docs/design/release-update.md §5.2の(3)。--yesのみでは書かない。トークンは書かない）。推定はdeploy/install/lib.shのrelease_source_of_tree
ask_release_source() {
  [ -e "$REPO_DIR/.git" ] && [ -f "$DEPLOY_DIR/install/lib.sh" ] || return 0
  _guess=$(sh -c '. "$1/install/lib.sh"; . "$2/lib.sh"; release_source_of_tree "$1" || exit 1
    printf "%s\n%s\n%s\n%s\n" "$REL_PROVIDER" "$REL_REPO" "$REL_BASE_URL" "$(release_source_label)"' sh "$DEPLOY_DIR" "$SCRIPT_DIR" 2>/dev/null) || return 0
  # 端末のときのみ聞く（SELF_UPDATE_PROMPT=1は試験用に、端末でなくても聞く）
  [ "$PLAN_ONLY" -eq 0 ] && { [ -t 0 ] || [ "${SELF_UPDATE_PROMPT-}" = 1 ]; } && [ -f "$ENV_FILE" ] || return 0
  _g_provider=$(printf '%s\n' "$_guess" | sed -n 1p)
  _g_repo=$(printf '%s\n' "$_guess" | sed -n 2p)
  _g_base=$(printf '%s\n' "$_guess" | sed -n 3p)
  _g_label=$(printf '%s\n' "$_guess" | sed -n 4p)
  printf '新しいバージョンをこの取得元（%s）で確認しますか？（1日に1回確認し、自動では更新しません） [yes/no] ' "$_g_label"
  _answer=''
  read -r _answer || _answer=''
  case "$_answer" in
    yes)
      {
        printf '\n# 新しいバージョンの取得元（docs/design/release-update.md §5.2）\n'
        printf 'MIRUNE_RELEASE_PROVIDER=%s\nMIRUNE_RELEASE_REPO=%s\n' "$_g_provider" "$_g_repo"
        [ -z "$_g_base" ] || printf 'MIRUNE_RELEASE_BASE_URL=%s\n' "$_g_base"
      } >>"$ENV_FILE"
      PROVIDER=$_g_provider REPO=$_g_repo BASE_URL=$_g_base
      say 'deploy/.envに取得元を記録しました。'
      ;;
    no)
      printf '\n# 新しいバージョンの取得元（docs/design/release-update.md §5.2）\nMIRUNE_RELEASE_PROVIDER=none\n' >>"$ENV_FILE"
      PROVIDER=none
      ;;
    *) die '取得元の確認を中止しました（何も変更していません）。' ;;
  esac
}
[ -n "$PROVIDER" ] || [ "$TUNER_PC" -eq 1 ] || dotenv_has "$ENV_FILE" MIRUNE_RELEASE_PROVIDER || ask_release_source
if [ "$TUNER_PC" -eq 1 ] && [ "${PROVIDER:-none}" = none ]; then
  die '新しいバージョンの取得元が記録されていません。./install/install.sh --tuner-pc --set RELEASE_SOURCE=yes を実行してから、もう一度実行してください。'
fi

case "$PROVIDER" in
  github) API=https://api.github.com/repos/$REPO ;;
  gitlab)
    case "$BASE_URL" in
      https://*) ;;
      http://*) die 'MIRUNE_RELEASE_BASE_URLがhttpです。取得はhttpsのみ受け付けます。' ;;
      *) die 'MIRUNE_RELEASE_BASE_URLに、GitLabのアドレス（https://<GitLabのホスト>）を設定してください。' ;;
    esac
    BASE_URL=${BASE_URL%/}
    printf '%s\n' "$BASE_URL" | grep -Eq '^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~/-]*)?$' ||
      die "MIRUNE_RELEASE_BASE_URLの形が不正です：$BASE_URL"
    API=$BASE_URL/api/v4/projects/$(printf '%s' "$REPO" | sed 's|/|%2F|g')
    ;;
  none) die '新しいバージョンを確認しない設定です（MIRUNE_RELEASE_PROVIDER=none）。手順書（docs/runbook/install.md の7.1）の手順で更新してください。' ;;
  '') die '新しいバージョンの取得元が設定されていません。端末で ./update/self-update.sh を実行して取得元を確認するか、deploy/.env にMIRUNE_RELEASE_PROVIDERとMIRUNE_RELEASE_REPOを追加してください（docs/runbook/install.md の「新しいバージョンの取得元の設定」）。' ;;
  *) die "MIRUNE_RELEASE_PROVIDERの値が不正です：$PROVIDER（github・gitlab・noneのいずれか）" ;;
esac
printf '%s\n' "$REPO" | grep -Eq '^[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)+$' || die "MIRUNE_RELEASE_REPOの形が不正です：${REPO:-（空）}"
[ "$PROVIDER" != github ] || printf '%s\n' "$REPO" | grep -Eq '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' ||
  die "GitHubのMIRUNE_RELEASE_REPOは <所有者>/<リポジトリ> の形にしてください：$REPO"
case "$TOKEN" in
  '' | *[!A-Za-z0-9_.-]*) [ -z "$TOKEN" ] || die 'MIRUNE_RELEASE_TOKENに使用できない文字が含まれています。' ;;
esac
say "取得元：$PROVIDER $REPO"

# $1=URL $2=保存先 $3=Acceptの値（省略可）。トークンは引数に出さず、curlの設定として標準入力から渡す
fetch() {
  {
    printf 'url = "%s"\n' "$1"
    if [ -n "$TOKEN" ]; then
      if [ "$PROVIDER" = github ]; then
        printf 'header = "Authorization: Bearer %s"\n' "$TOKEN"
      else
        printf 'header = "PRIVATE-TOKEN: %s"\n' "$TOKEN"
      fi
    fi
    [ -z "${3-}" ] || printf 'header = "Accept: %s"\n' "$3"
  } | curl -fsSL --proto '=https' --proto-redir '=https' --retry 2 --connect-timeout 20 --max-time 1800 -o "$2" -K -
}

# --- 対象のバージョン ----------------------------------------------------------

WORK=$(mktemp -d)
step fetch 'リリースの確認と取得'
if [ -z "$TARGET_TAG" ]; then
  if [ "$PROVIDER" = github ]; then
    fetch "$API/releases/latest" "$WORK/latest.json" application/vnd.github+json ||
      die '最新のリリースを取得できませんでした（ネットワーク、取得元の設定、トークンを確認してください）。'
  else
    fetch "$API/releases?per_page=20" "$WORK/latest.json" ||
      die '最新のリリースを取得できませんでした（ネットワーク、取得元の設定、トークンを確認してください）。'
  fi
  # 正式版のタグ（vX.Y.Z）のうち、最も新しいもの。先行版（-rc など）は対象にしない
  TARGET_TAG=$(grep -o '"tag_name"[[:space:]]*:[[:space:]]*"[^"]*"' "$WORK/latest.json" | sed 's/.*"\([^"]*\)"$/\1/' |
    grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sed 's/^v//' | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1 | sed 's/^/v/' || true)
  [ -n "$TARGET_TAG" ] || die 'リリースが見つかりません。'
  # チューナーPCは、同じバージョンでもtuner-pc.shを実行する（途中で停止した更新のやり直し。変更がなければ何もしない）
  if [ "$(version_cmp "${TARGET_TAG#v}" "$CURRENT")" -eq 0 ] && [ "$INCLUDE_RECORDING" -eq 0 ] && [ "$PLAN_ONLY" -eq 0 ] &&
    [ "$TUNER_PC" -eq 0 ]; then
    say "すでに最新のバージョンです（$TARGET_TAG）。"
    exit 0
  fi
fi
printf '%s\n' "$TARGET_TAG" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$' || die "バージョンは v<大>.<中>.<小> の形にしてください：$TARGET_TAG"
TARGET=${TARGET_TAG#v}
CMP=$(version_cmp "$TARGET" "$CURRENT")
if [ "$CMP" -lt 0 ]; then
  die "現在（$CURRENT）より古いバージョン（$TARGET）には更新できません。"
fi
if [ "$CMP" -eq 0 ] && [ "$SOURCE_KIND" = git ]; then
  _head=$(repo_git "$REPO_DIR" rev-parse --verify -q HEAD || true)
  _tagc=$(repo_git "$REPO_DIR" rev-parse --verify -q "refs/tags/$TARGET_TAG^{commit}" || true)
  [ -n "$_tagc" ] && [ "$_head" = "$_tagc" ] ||
    die "現在のソースは${TARGET_TAG}のタグの位置ではありません（開発中のコミット）。gitで手動で更新してから、update.shを実行してください。"
fi
say "更新先のバージョン：$TARGET"

# --- 取得と照合 ----------------------------------------------------------------

NAME=mirune-$TARGET
DL=$DOWNLOAD_DIR/$TARGET
rm -rf "$DL"
mkdir -p "$DL"
FILES="$NAME.tar.gz release.json SHA256SUMS"
if [ "$PROVIDER" = github ]; then
  fetch "$API/releases/tags/$TARGET_TAG" "$WORK/release.json" application/vnd.github+json ||
    die "リリース${TARGET_TAG}が見つかりません。"
  for _file in $FILES; do
    if [ -n "$TOKEN" ]; then
      # 公開されていないリポジトリは、APIの成果物のURLから取得する
      _asset=$(tr ',{}[]' '\n\n\n\n\n' <"$WORK/release.json" | sed 's/^[[:space:]]*//' | awk -v name="$_file" '
        /^"url"[[:space:]]*:/ { u = $0; sub(/^"url"[[:space:]]*:[[:space:]]*"/, "", u); sub(/".*$/, "", u); if (u ~ /\/releases\/assets\/[0-9]+$/) last = u }
        /^"name"[[:space:]]*:/ { n = $0; sub(/^"name"[[:space:]]*:[[:space:]]*"/, "", n); sub(/"[[:space:]]*$/, "", n); if (n == name && last != "") { print last; exit } }')
      [ -n "$_asset" ] || die "リリース${TARGET_TAG}に${_file}がありません。"
      fetch "$_asset" "$DL/$_file" application/octet-stream || die "${_file}を取得できませんでした。"
    else
      fetch "https://github.com/$REPO/releases/download/$TARGET_TAG/$_file" "$DL/$_file" || die "${_file}を取得できませんでした。"
    fi
  done
else
  fetch "$API/releases/$TARGET_TAG" "$WORK/release.json" || die "リリース${TARGET_TAG}が見つかりません。"
  for _file in $FILES; do
    fetch "$API/packages/generic/mirune/$TARGET/$_file" "$DL/$_file" || die "${_file}を取得できませんでした。"
  done
fi

step checksum '照合'
# $1=ファイル名。SHA256SUMSの値と、取得したファイルのSHA-256が一致すれば成功
checksum_ok() {
  _want=$(awk -v f="$1" '$2 == f || $2 == "*" f { print $1; exit }' "$DL/SHA256SUMS")
  [ -n "$_want" ] && [ "$(hash_stdin <"$DL/$1")" = "$_want" ]
}
for _file in "$NAME.tar.gz" release.json; do
  if ! checksum_ok "$_file"; then
    rm -rf "$DL"
    die "${_file}のSHA-256が、SHA256SUMSと一致しません。取得したファイルは削除しました（何も変更していません）。"
  fi
done
say 'SHA-256の照合が一致しました。'

# release.jsonの値（JSON.stringifyの2字下げの形。1行に1つの鍵）
manifest_value() {
  sed -n "s/^[[:space:]]*\"$1\"[[:space:]]*:[[:space:]]*\"\\(.*\\)\",\\{0,1\\}[[:space:]]*\$/\\1/p" "$DL/release.json" | head -n 1
}
[ "$(manifest_value version)" = "$TARGET" ] || die "release.jsonのバージョンが、${TARGET}と一致しません。"
MIN_FROM=$(manifest_value minUpdateFrom)
MIRAKC_HASH=$(sed -n 's/^[[:space:]]*"mirakc"[[:space:]]*:[[:space:]]*"\([0-9a-f]*\)".*/\1/p' "$DL/release.json" | head -n 1)
BEFORE_UPDATE_RAW=$(manifest_value beforeUpdate)
BEFORE_UPDATE=$(printf '%s' "$BEFORE_UPDATE_RAW" | awk '{ gsub(/\\n/, "\n"); gsub(/\\"/, "\""); print }')
# minUpdateFromは録画サーバーのDBと設定の移行の条件。チューナーPCにはない
if [ "$TUNER_PC" -eq 0 ] && [ -n "$MIN_FROM" ] && [ "$(version_cmp "$CURRENT" "$MIN_FROM")" -lt 0 ]; then
  die "現在のバージョン（$CURRENT）から${TARGET}へは、このコマンドで更新できません（${MIN_FROM}以降が必要です）。手順書（docs/runbook/install.md の7.1）と、リリースの説明の「更新の前に」を読んで、手動で更新してください。"
fi

# 展開する前に、中身がすべて mirune-<版>/ の下にあることを確かめる（外へ書く項目を拒否する）
tar -tzf "$DL/$NAME.tar.gz" >"$WORK/entries" || die "${NAME}.tar.gzを読み取れません。"
if grep -Ev "^$NAME/" "$WORK/entries" | grep -q . || grep -Eq '(^|/)\.\.(/|$)' "$WORK/entries"; then
  die "${NAME}.tar.gzの中身の形が不正です。"
fi
mkdir "$WORK/tree"
tar -xzf "$DL/$NAME.tar.gz" -C "$WORK/tree" || die "${NAME}.tar.gzを展開できません。"
NEW=$WORK/tree/$NAME
[ -f "$NEW/deploy/update/update.sh" ] && [ -f "$NEW/deploy/RELEASE" ] || die "${NAME}.tar.gzに、更新コマンドがありません。"

# update.shへ渡す引数
set --
[ "$INCLUDE_RECORDING" -eq 0 ] || set -- "$@" --include-recording
[ "$WAIT_CONVERT" -eq 1 ] || set -- "$@" --no-wait-convert
[ -z "$CONVERT_TIMEOUT" ] || set -- "$@" --convert-timeout "$CONVERT_TIMEOUT"

# --- 見込み（--plan） ----------------------------------------------------------

GIT_CLEAN=null
if [ "$SOURCE_KIND" = git ]; then
  if [ -z "$(repo_git "$REPO_DIR" status --porcelain || echo x)" ]; then GIT_CLEAN=true; else GIT_CLEAN=false; fi
fi

if [ "$PLAN_ONLY" -eq 1 ]; then
  step plan '見込みの作成'
  # update.sh --planは、自分で「exec 8>&1 1>&2」をして、受け取った標準出力にJSONのみを書く。
  # ここで「8>&1 >&2」を渡すと、update.shのexecでfd 8が標準エラーへ向き直り、JSONを受け取れない。
  # fd 8は閉じて渡し、update.shがexecせずにfd 8へ書けば失敗させる
  _plan=$(UPDATE_PLAN_TREE=$NEW UPDATE_PLAN_MIRAKC_HASH=$MIRAKC_HASH MIRUNE_UPDATE_PARENT=self-update \
    sh "$NEW/deploy/update/update.sh" --plan "$@" 8>&-) || die '見込みを作成できませんでした。'
  case "$_plan" in '{'*'}') ;; *) die '見込みの出力の形が不正です。' ;; esac
  printf '{"current":%s,"target":%s,"tag":%s,"minUpdateFrom":%s,"beforeUpdate":%s,"source":{"kind":"%s","clean":%s},"plan":%s}\n' \
    "$(json_string "$CURRENT_FULL")" "$(json_string "$TARGET")" "$(json_string "$TARGET_TAG")" "$(json_string "$MIN_FROM")" \
    "$(json_string "$BEFORE_UPDATE")" "$SOURCE_KIND" "$GIT_CLEAN" "$_plan" >&8
  exit 0
fi

# --- 確認 ----------------------------------------------------------------------

if [ -n "$BEFORE_UPDATE" ]; then
  say ''
  say '更新の前に読む事項：'
  printf '%s\n' "$BEFORE_UPDATE" | sed 's/^/  /'
fi
if [ "$ASSUME_YES" -eq 0 ]; then
  say ''
  printf '%s から %s へ更新しますか？ [yes/no] ' "$CURRENT_FULL" "$TARGET"
  _answer=''
  read -r _answer || _answer=''
  [ "$_answer" = yes ] || { say '更新を中止しました（何も変更していません）。'; exit 0; }
fi

# --- ソースの置き換え ----------------------------------------------------------

# .envに取得元がなければ、deploy/RELEASEの値を転記する（docs/design/release-update.md §5.2の(1)。次回から.envを読む）
# チューナーPCの取得元は、tuner-pc.shが記録する
if [ "$FROM_RELEASE_FILE" -eq 1 ] && [ "$TUNER_PC" -eq 0 ] && [ -f "$ENV_FILE" ]; then
  {
    printf '\n# 新しいバージョンの取得元（deploy/RELEASEから転記。docs/design/release-update.md §5.2）\n'
    printf 'MIRUNE_RELEASE_PROVIDER=%s\nMIRUNE_RELEASE_REPO=%s\nMIRUNE_RELEASE_BASE_URL=%s\n' "$PROVIDER" "$REPO" "$BASE_URL"
  } >>"$ENV_FILE"
fi

# 成果物の木を、控えから元に戻す（新しいリリースで増えたファイルは削除する）
restore_release_tree() {
  [ -n "${BACKUP_TAR-}" ] && [ -f "$BACKUP_TAR" ] || return 1
  tar -tzf "$BACKUP_TAR" | sed -e 's|^\./||' -e '/\/$/d' | LC_ALL=C sort >"$WORK/files.backup" || return 1
  if [ -f "$WORK/files.new" ]; then
    LC_ALL=C comm -23 "$WORK/files.new" "$WORK/files.backup" | while IFS= read -r _f; do
      case "$_f" in '' | /* | ../* | */../*) continue ;; esac
      rm -f "$REPO_DIR/$_f"
    done
  fi
  owner_fix_add "$WORK/files.backup"
  tar --no-same-owner -xzf "$BACKUP_TAR" -C "$REPO_DIR" || return 1
  if [ -f "$WORK/files.old" ]; then cp "$WORK/files.old" "$INSTALL_STATE/release-files"; else rm -f "$INSTALL_STATE/release-files"; fi
}

# ソースを更新の前の位置に戻す
restore_source() {
  if [ "$SOURCE_KIND" = git ]; then
    git_owner -c advice.detachedHead=false checkout --quiet --detach "$OLD_COMMIT" || return 1
    if [ -n "$OLD_BRANCH" ] && [ "$(repo_git "$REPO_DIR" rev-parse --verify -q "refs/heads/$OLD_BRANCH" || true)" = "$OLD_COMMIT" ]; then
      git_owner checkout --quiet "$OLD_BRANCH" || true
    fi
  else
    restore_release_tree
  fi
}

step source 'ソースの置き換え'
# 同じバージョン（途中で停止した更新のやり直し、全録のみの再作成）は、ソースはすでに更新先なので置き換えない。
# 途中で停止した更新の記録（previous-release.new）と前のソースの控えは、そのまま使う（1つ前のバージョンを失わない）
SOURCE_REPLACED=0
if [ "$CMP" -eq 0 ]; then
  say "ソースはすでに${TARGET}です。置き換えずに、更新コマンドを実行します。"
  if [ -f "$PREV_RELEASE_NEW" ] && [ "$(sed -n 's/^target=//p' "$PREV_RELEASE_NEW" | head -n 1)" != "$TARGET" ]; then
    rm -f "$PREV_RELEASE_NEW"
  fi
elif [ "$SOURCE_KIND" = git ]; then
  if [ "$GIT_CLEAN" != true ]; then
    repo_git "$REPO_DIR" status --porcelain | head -n 10 | sed 's/^/  /' || true
    die 'ソースに変更があるため、置き換えずに中止しました（git status で確認できます。変更を戻すか、コミットしてから実行してください）。'
  fi
  OLD_COMMIT=$(repo_git "$REPO_DIR" rev-parse --verify HEAD) || die 'ソースの現在の位置を読み取れません。'
  OLD_BRANCH=$(repo_git "$REPO_DIR" symbolic-ref -q --short HEAD || true)
  # 取得に認証の入力が必要な環境で、入力を待って停止しないように（GIT_TERMINAL_PROMPT=0は上で設定済み）
  if [ ! -t 0 ] && [ -z "${GIT_SSH_COMMAND-}" ]; then GIT_SSH_COMMAND='ssh -o BatchMode=yes'; export GIT_SSH_COMMAND; fi
  git_owner fetch --quiet --tags origin ||
    die 'gitで新しいバージョンを取得できませんでした（何も変更していません）。この環境では、ソースを手動で取得してから update.sh を実行してください。'
  _tag_commit=$(repo_git "$REPO_DIR" rev-parse --verify -q "refs/tags/$TARGET_TAG^{commit}" || true)
  [ -n "$_tag_commit" ] || die "gitのタグ${TARGET_TAG}が見つかりません（何も変更していません）。"
  _tag_version=$(repo_git "$REPO_DIR" show "$TARGET_TAG:package.json" | sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
  [ "$_tag_version" = "$TARGET" ] || die "gitのタグ${TARGET_TAG}のpackage.jsonのバージョン（${_tag_version:-不明}）が一致しません。"
  { printf 'version=%s\nsource=git:%s\nsource_branch=%s\nstarted_at=%s\ntarget=%s\n' \
    "$CURRENT_FULL" "$OLD_COMMIT" "$OLD_BRANCH" "$(date +%s)" "$TARGET"; } >"$PREV_RELEASE_NEW"
  git_owner -c advice.detachedHead=false checkout --quiet --detach "$TARGET_TAG" ||
    die "${TARGET_TAG}に切り替えられませんでした。"
  SOURCE_REPLACED=1
  say "ソースを${TARGET_TAG}に切り替えました（前の位置：$(printf '%.12s' "$OLD_COMMIT")）。"
else
  BACKUP_TAR=$STATE_DIR/source-$CURRENT_FULL.tar.gz
  _excl=''
  for _p in $KEEP_PATHS; do _excl="$_excl --exclude=./$_p"; done
  # shellcheck disable=SC2086 # 除外のパスは空白を含まない
  tar -czf "$BACKUP_TAR.tmp" $_excl --exclude=.env -C "$REPO_DIR" . ||
    { rm -f "$BACKUP_TAR.tmp"; die '現在のソースの控えを作成できませんでした（何も変更していません）。'; }
  mv -f "$BACKUP_TAR.tmp" "$BACKUP_TAR"
  { printf 'version=%s\nsource=tar:%s\nstarted_at=%s\ntarget=%s\n' "$CURRENT_FULL" "$BACKUP_TAR" "$(date +%s)" "$TARGET"; } >"$PREV_RELEASE_NEW"
  # この環境の固有のものは、新しいリリースに含まれていても上書きしない
  for _p in $KEEP_PATHS; do rm -rf "${NEW:?}/$_p"; done
  (cd "$NEW" && find . \( -type f -o -type l \) | sed 's|^\./||' | LC_ALL=C sort) >"$WORK/files.new"
  mkdir -p "$INSTALL_STATE"
  if [ -f "$INSTALL_STATE/release-files" ]; then
    cp "$INSTALL_STATE/release-files" "$WORK/files.old"
    # 復元のために、前のリリースのファイルの一覧も控える（ソースの控えと同じく1世代のみ）
    if cp "$INSTALL_STATE/release-files" "$STATE_DIR/release-files-$CURRENT_FULL" 2>/dev/null; then
      printf 'release_files=%s\n' "$STATE_DIR/release-files-$CURRENT_FULL" >>"$PREV_RELEASE_NEW"
    fi
  fi
  owner_fix_add "$WORK/files.new"
  (cd "$NEW" && tar -cf - .) | (cd "$REPO_DIR" && tar --no-same-owner -xf -) || {
    restore_release_tree
    die '新しいソースを展開できませんでした。ソースを元に戻しました。'
  }
  # 前のリリースにあって新しいリリースにないファイルを削除する（前回に展開したファイルの一覧があるときのみ）
  if [ -f "$WORK/files.old" ]; then
    LC_ALL=C comm -23 "$WORK/files.old" "$WORK/files.new" | while IFS= read -r _f; do
      case "$_f" in '' | /* | ../* | */../*) continue ;; esac
      _keep=0
      for _p in $KEEP_PATHS; do case "$_f" in "$_p" | "$_p"/*) _keep=1 ;; esac; done
      [ "$_keep" -eq 1 ] || rm -f "$REPO_DIR/$_f"
    done
  fi
  cp "$WORK/files.new" "$INSTALL_STATE/release-files"
  SOURCE_REPLACED=1
  say "ソースを${TARGET}に置き換えました（前のソースの控え：$BACKUP_TAR）。"
fi

# --- チューナーPC --------------------------------------------------------------

if [ "$TUNER_PC" -eq 1 ]; then
  step update 'チューナーPCのインストーラー（tuner-pc.sh）の実行'
  RC=0
  # --yesは渡さない（受信を中断する確認を省略しないように）
  sh "$DEPLOY_DIR/install/tuner-pc.sh" || RC=$?
  if [ "$RC" -ne 0 ] && [ "$RC" -ne 2 ]; then
    say "更新は途中で停止しました。ソースは${TARGET}のままです。原因を修正してから、./install/install.sh --tuner-pc を実行してください。"
    exit "$RC"
  fi
else

# --- 新しい木の更新コマンド ----------------------------------------------------

step update '更新コマンド（update.sh）の実行'
rm -f "$STATE_DIR/last-result"
RC=0
MIRUNE_UPDATE_PARENT=self-update sh "$DEPLOY_DIR/update/update.sh" "$@" || RC=$?

# Miruneの画面（web）のコンテナが動作していて、ヘルスチェックが正常（ヘルスチェックがなければ動作している）なら成功
web_healthy() {
  _wc=$(docker ps -q --filter "label=com.docker.compose.project=$PROJECT_NAME" --filter label=com.docker.compose.service=web \
    --filter status=running 2>/dev/null </dev/null | head -n 1 || true)
  [ -n "$_wc" ] || return 1
  _wh=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$_wc" 2>/dev/null </dev/null || true)
  case "$_wh" in healthy | none) return 0 ;; esac
  return 1
}

# 画面が応答するまで、最大WEB_WAIT秒待機する。応答すれば成功
web_responds() {
  _waited=0
  while :; do
    if web_healthy; then return 0; fi
    [ "$_waited" -lt "$WEB_WAIT" ] || return 1
    sleep "$WEB_POLL"
    _waited=$((_waited + WEB_POLL))
  done
}

# 自動の復元（docs/design/release-update.md §8.1の本体の再作成）。この更新の前の記録で、データベースも含めて戻す
auto_rollback() {
  CURRENT_KEY=rollback
  say ''
  say "== Miruneの画面が$((WEB_WAIT / 60))分以内に応答しないため、元のバージョン（${CURRENT_FULL}）に自動で復元します"
  progress running '元のバージョンへの自動の復元'
  if ! record_restorable "$PREV_RELEASE_NEW"; then
    warn '復元の記録が不足しているため、元のバージョンに自動で復元できませんでした。手順書（docs/runbook/install.md の7.1）に従って確認してください。'
    write_last_rollback 1 1 "$CURRENT_FULL" 0
    return 1
  fi
  _adb=0
  if record_needs_database "$PREV_RELEASE_NEW"; then _adb=1; fi
  [ "$_adb" -eq 0 ] || say 'この更新はデータベースを更新していたため、データベースも更新の直前の状態に復元します。'
  if run_rollback "$PREV_RELEASE_NEW" "$_adb" 1; then
    say "更新を完了できなかったため、元のバージョン（${CURRENT_FULL}）に復元しました。全録（mirakc-a）には触れていません。"
    return 0
  fi
  warn "元のバージョン（${CURRENT_FULL}）に自動で復元できませんでした。手順書（docs/runbook/install.md の7.1）に従って確認してください。"
  return 1
}

if [ "$RC" -ne 0 ] && [ "$RC" -ne 2 ]; then
  CHANGED_AT_FAIL=$(sed -n 's/^changed=//p' "$STATE_DIR/last-result" 2>/dev/null || true)
  # コンテナに触れる前（build、全録の変更の判定まで）の失敗なら、動作しているのは古いバージョンのまま。ソースも戻す
  if [ "$SOURCE_REPLACED" -eq 1 ] && [ "$CHANGED_AT_FAIL" = 0 ]; then
    step source-restore 'ソースを元に戻す'
    if restore_source; then
      rm -f "$PREV_RELEASE_NEW"
      # 控えのタグを、1つ前の更新の記録のイメージに戻す（update.shが、この更新の前のイメージに付け替えていた）
      tag_record_images "$PREV_RELEASE_FILE"
      say "コンテナは置き換えていないため、ソースを${CURRENT_FULL}に戻しました（動作しているのは${CURRENT_FULL}のままです）。"
    else
      warn "ソースを${CURRENT_FULL}に戻せませんでした。手順書（docs/runbook/install.md の7.1）に従って確認してください。"
    fi
  elif [ "$CHANGED_AT_FAIL" = 1 ] && ! web_responds; then
    # コンテナに触れたあとで失敗し、画面も応答しない（画面から復元を指示できない）ときのみ、自動で戻す
    auto_rollback || true
  else
    say "更新は途中で停止しました。ソースは${TARGET}のままです。原因を修正してから、もう一度 ./update/self-update.sh --to $TARGET_TAG を実行するか、./update/self-update.sh --rollback で元のバージョンに復元してください。"
  fi
  exit "$RC"
fi
fi

# --- 終わり：控えを1世代のみ残す ----------------------------------------------------

# 同じバージョンのやり直しでは、前のソースの控えを残す（今回は作成していないため）
if [ "$SOURCE_REPLACED" -eq 1 ]; then
  for _old in "$STATE_DIR"/source-*.tar.gz; do
    [ -f "$_old" ] || continue
    [ "$_old" = "${BACKUP_TAR-}" ] || rm -f "$_old"
  done
  for _old in "$STATE_DIR"/release-files-*; do
    [ -f "$_old" ] || continue
    [ "$_old" = "$STATE_DIR/release-files-$CURRENT_FULL" ] || rm -f "$_old"
  done
fi
for _old in "$DOWNLOAD_DIR"/*; do
  [ -d "$_old" ] || continue
  [ "$_old" = "$DL" ] || rm -rf "$_old"
done
exit "$RC"
