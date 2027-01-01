# update.shが使う関数（POSIX sh）。テストからも読み込む。
#
# 全録（mirakc-a）に変更があるかは、次の3つで判定する。どれも「作り直すと録画が途切れる」変更を見る。
#   image       イメージの中身の指紋（層のdiff IDの並びと、起動に効く設定）。基準は、mirakc-aを作った
#               ときに記録した指紋。イメージIDはbuildのたびに変わる（BuildKitのattestationや、
#               タグの付け替えで動いているコンテナのイメージを引けなくなる）ので使わない
#   definition  動いているコンテナのcom.docker.compose.config-hashラベルと、
#               docker compose config --hashが返す値（Compose自身が「作り直す」と決める基準と同じ）
#   files       deploy/mirakc/ のうちイメージに入るファイルの内容と、前回記録した内容
# 判定の結果は1行1項目で出す：changed:<項目> / unknown:<項目>（同じなら何も出さない）。
#
# 状態ディレクトリ（STATE_DIR）：
#   mirakc-a.files-hash  deploy/mirakc/ の内容の指紋。全録を作り直したとき、--baselineのときに記録する
#   mirakc-a.image-fp    mirakc-aのイメージの中身の指紋。同上

WARNINGS=0

say() {
  printf '%s\n' "$*"
}

warn() {
  printf '警告：%s\n' "$*"
  WARNINGS=$((WARNINGS + 1))
}

hash_stdin() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum | cut -d' ' -f1
  else
    shasum -a 256 | cut -d' ' -f1
  fi
}

# $1=ディレクトリ。イメージに入るファイル（テスト、package.jsonなどを除く）の名前と中身の指紋
dir_fingerprint() {
  [ -d "$1" ] || return 1
  (
    cd "$1" || exit 1
    find . -type f \
      ! -path './node_modules/*' ! -name '*.test.ts' ! -name 'package.json' \
      ! -name 'tsconfig.json' ! -name 'vitest.config.ts' ! -name '*.tsbuildinfo' |
      LC_ALL=C sort |
      while IFS= read -r f; do
        printf '%s\n' "$f"
        cat "$f"
        printf '\n'
      done
  ) | hash_stdin
}

# $1=deploy/mirakc/。mirakcのイメージ（AとBで共通）の入力の指紋。buildのとき環境変数MIRUNE_MIRAKC_BUILD_HASHで
# 渡され、イメージのラベルmirune.build-hashになる。Dockerfileは同じディレクトリのファイルしかCOPYしない
mirakc_build_hash() {
  dir_fingerprint "$1"
}

# $1=リポジトリのルート $2以降=ルートからの相対のパス（ファイルかディレクトリ）。名前と中身の指紋。
# .dockerignoreで除かれるもの（node_modules、.next、dist、.env）と、試験・Pythonの作業ファイルは入れない（イメージに入らない）。
# compose.local.ymlは、チューナーPCのインストーラーが生成するそのマシンの固有の定義なので入れない（指紋を比べるため）。
# 時刻やパーミッションには左右されない。パスが1つでもなければ失敗（指紋が空になり、更新は作る側に倒れる）
paths_fingerprint() {
  [ "$#" -ge 2 ] || return 1
  _root=$1
  shift
  # 先に確かめる（パイプの中で失敗しても、空の入力の指紋が返ってしまうため）
  (cd "$_root" && for _p in "$@"; do [ -e "$_p" ] || exit 1; done) || return 1
  (
    cd "$_root" || exit 1
    find "$@" -type f \
      ! -path '*/node_modules/*' ! -path '*/.next/*' ! -path '*/dist/*' ! -path '*/tests/*' ! -path '*/__pycache__/*' \
      ! -name '*.test.ts' ! -name '*.test.tsx' ! -name '*.tsbuildinfo' ! -name '*.pyc' ! -name '.env' ! -name '.env.*' \
      ! -name 'compose.local.yml' |
      LC_ALL=C sort |
      while IFS= read -r f; do
        printf '%s\n' "$f"
        cat "$f"
        printf '\n'
      done
  ) | hash_stdin
}

# $1=リポジトリのルート。表示用のバージョン（docs/design/release-update.md §3.1）。画面に出し、webとworkerの
# イメージに焼き込む。イメージのタグ（MIRUNE_VERSION）とは別のもの。
#   deploy/RELEASEがある（リリースの成果物から入れた木）   そのversion=の値
#   HEADがv<package.jsonのversion>のタグで、変更がない      <版>
#   それ以外                                             <版>-dev+<短いコミット>（変更があれば末尾に.dirty）
# 開発の形のコミットは、HEADではなく、web・workerのイメージの入力を最後に変えたコミット。「変更」も入力のパスだけを見る
# （文書だけのコミットでバージョンが変わると、webとworkerが作り直され、更新が変換の完了を待つため）
# gitの木でない・gitがないときは<版>-dev。package.jsonから版を読めなければ失敗
app_version() {
  _av=$(sed -n 's/^version=//p' "$1/deploy/RELEASE" 2>/dev/null | head -n 1 | tr -d '\r')
  if [ -n "$_av" ]; then
    printf '%s\n' "$_av"
    return 0
  fi
  _av=$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$1/package.json" 2>/dev/null | head -n 1)
  [ -n "$_av" ] || return 1
  # 親のリポジトリを読まないよう、ルートに.gitがあるときだけgitに聞く
  _av_head=''
  if [ -e "$1/.git" ]; then _av_head=$(repo_git "$1" rev-parse --verify -q HEAD || true); fi
  if [ -z "$_av_head" ]; then
    printf '%s-dev\n' "$_av"
    return 0
  fi
  _av_dirty=''
  if ! _av_status=$(image_inputs_git "$1" status --porcelain --untracked-files=no) || [ -n "$_av_status" ]; then _av_dirty=.dirty; fi
  if [ -z "$_av_dirty" ] && [ "$(repo_git "$1" rev-parse --verify -q "refs/tags/v$_av^{commit}" || true)" = "$_av_head" ]; then
    printf '%s\n' "$_av"
  else
    _av_commit=$(image_inputs_git "$1" log -1 --format=%h || true)
    [ -n "$_av_commit" ] || _av_commit=$(repo_git "$1" rev-parse --short HEAD)
    printf '%s-dev+%s%s\n' "$_av" "$_av_commit" "$_av_dirty"
  fi
}

# $1=リポジトリのルート $2以降=gitの引数。対象を、webとworkerのイメージの入力（両方の指紋のパスの和。指紋と同じく
# 試験は除く）に絞る
image_inputs_git() {
  _ig_root=$1
  shift
  # shellcheck disable=SC2086
  repo_git "$_ig_root" "$@" -- $_BUILD_COMMON $_BUILD_WEB $_BUILD_WORKER $_BUILD_NOTICES \
    ':(exclude)*.test.ts' ':(exclude)*.test.tsx' ':(exclude)*/tests/*'
}

# $1=リポジトリのルート $2以降=gitの引数。木の持ち主と違う利用者（sudo）でも読み、indexを書き換えない
repo_git() {
  _rg_root=$(cd "$1" && pwd -P) || return 1
  shift
  git --no-optional-locks -c "safe.directory=$_rg_root" -C "$_rg_root" "$@" 2>/dev/null </dev/null
}

# $1=.env。.envのMIRUNE_VERSIONはイメージのタグになるため、その場でbuildする配り方（MIRUNE_IMAGE_PREFIXが空）で
# 書くと全サービスのタグが変わり、全録（mirakc-a）の定義が変わったと判定される（docs/design/release-update.md §3.2）。その状態なら成功
env_version_conflict() {
  [ -f "$1" ] || return 1
  grep -q '^MIRUNE_VERSION=' "$1" || return 1
  [ -z "$(sed -n 's/^MIRUNE_IMAGE_PREFIX=//p' "$1" | tail -n 1 | tr -d "\"'")" ]
}

# env_version_conflictで中止するときの文
ENV_VERSION_CONFLICT_TEXT='deploy/.env にMIRUNE_VERSIONがあります。すべてのイメージのタグが変わり、全録の再作成が必要になるため、この行を削除してから、もう一度実行してください。'

# 各イメージのDockerfileが読むもの（COPY／ADDの元と、.dockerignore）。Dockerfileの入力を変えたら、ここも合わせる。
# 共通：pnpmの依存の定義、TypeScriptの共通の設定、共有のコード
_BUILD_COMMON='.dockerignore package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json apps/web/package.json apps/worker/package.json packages/shared deploy/vendor'
# webだけ、workerだけが読むもの、両方のイメージに入るライセンスの表示
# webはWindows側のファイルの指紋を、workerはチューナーPCの指紋を、buildのときにイメージへ書き込む（docs/design/release-update.md §10、§11）
_BUILD_WEB='apps/web deploy/web deploy/windows deploy/update/lib.sh'
_BUILD_WORKER='apps/worker deploy/worker deploy/mirakc deploy/tuner-pc deploy/update/lib.sh'
_BUILD_NOTICES='LICENSE THIRD_PARTY.md THIRD_PARTY_LICENSES.txt'
# paths_fingerprintと同じ引数。表示用のバージョンも指紋に含める（バージョンだけが変わっても作り、古いバージョンを
# 表示し続けないように）。バージョンを焼き込むwebとworkerだけが使う
versioned_fingerprint() {
  _vf=$(paths_fingerprint "$@") || return 1
  printf '%s\n%s\n' "$_vf" "$(app_version "$1")" | hash_stdin
}
# $1=リポジトリのルート。webのイメージ（db-migrateも同じイメージ）
web_build_hash() {
  # shellcheck disable=SC2086
  versioned_fingerprint "$1" $_BUILD_COMMON $_BUILD_WEB $_BUILD_NOTICES
}
# $1=リポジトリのルート。workerのイメージ（adminとresetも同じ）。flavorはタグが別になるので、指紋には入れない
worker_build_hash() {
  # shellcheck disable=SC2086
  versioned_fingerprint "$1" $_BUILD_COMMON $_BUILD_WORKER $_BUILD_NOTICES
}
# $1=リポジトリのルート。文字起こしのイメージ（cpuとcudaはタグが別）。コンテキストはdeploy/asr
asr_build_hash() {
  paths_fingerprint "$1" deploy/asr
}

# $1=リポジトリのルート。見張り（guard）のイメージ。コンテキストはリポジトリのルートで、入力はdeploy/storageとdeploy/lib
guard_build_hash() {
  paths_fingerprint "$1" deploy/storage deploy/lib
}

# $1=サービス。標準入力のcompose configから、そのサービス自身のimageを出す。
# compose config <サービス>は頼っているサービス（db-migrateなど）も出すため、先頭のimage:を取ると別のイメージになる
config_service_image() {
  awk -v svc="$1" '/^  [A-Za-z0-9._-]+:$/ { cur = $1; sub(/:$/, "", cur) } cur == svc && /^    image:/ { print $2; exit }'
}

# $1=イメージ（タグ）。ラベルmirune.build-hashの値（なければ空）
image_build_hash() {
  docker image inspect --format '{{ index .Config.Labels "mirune.build-hash" }}' "$1" 2>/dev/null </dev/null || true
}

# $1=イメージ $2=入力の指紋。イメージのラベルが同じ指紋なら成功（作り直しは要らない）。指紋が空なら失敗
image_is_current() {
  [ -n "$2" ] && [ "$(image_build_hash "$1")" = "$2" ]
}

# $1=動いているコンテナ。コンテナ（イメージ）のラベルmirune.build-hashの値（なければ空）
container_build_hash() {
  docker inspect --format '{{ index .Config.Labels "mirune.build-hash" }}' "$1" 2>/dev/null </dev/null || true
}

# $1=イメージ（タグかID）。イメージの中身の指紋を出す。調べられなければ失敗
image_fingerprint() {
  out=$(docker image inspect --format '{{json .RootFS.Layers}} {{json .Config.Entrypoint}} {{json .Config.Cmd}} {{json .Config.Env}} {{json .Config.ExposedPorts}} {{json .Config.Volumes}} {{json .Config.User}} {{json .Config.WorkingDir}} {{.Os}} {{.Architecture}}' "$1" 2>/dev/null </dev/null) || return 1
  [ -n "$out" ] || return 1
  printf '%s' "$out" | hash_stdin
}

# $1=状態ディレクトリ。記録したイメージの指紋（なければ空）
read_image_baseline() {
  if [ -f "$1/mirakc-a.image-fp" ]; then cat "$1/mirakc-a.image-fp"; fi
  return 0
}

# $1=状態ディレクトリ $2=指紋
record_image_baseline() {
  mkdir -p "$1"
  chmod 700 "$1" 2>/dev/null || true
  printf '%s\n' "$2" >"$1/mirakc-a.image-fp.tmp"
  mv "$1/mirakc-a.image-fp.tmp" "$1/mirakc-a.image-fp"
}

# 全録を作り直す前に置く「更新のコマンドで作り直す」印の中身。mirakcのentrypointが置くrestart-*.resultと同じ形
# （coordinatorが読んで、全録に関わる出来事として記録し、片づける。録りこぼしの切れ目の原因を、あとから突き合わせるため。
# docs/design/recording-report.md §3.2）。$1=UNIX秒
update_mark_text() {
  printf 'reason=update\nexit=\nuptime=\nat=%s\ninconsistent=0\nmessage=%s\n' "$1" '更新のコマンドで全録を再作成した'
}

# 印のファイル名。$1=UNIX秒
update_mark_name() {
  printf 'restart-%s-update.result' "$1"
}

# 全録の状態ディレクトリ（ホスト側）に印を置く。書きかけを読まれないよう、一時ファイルに書いてから入れ替える。
# $1=状態ディレクトリ $2=UNIX秒。置けたら0、ディレクトリがない・書けないなら1
write_update_mark() {
  [ -d "$1" ] || return 1
  name=$(update_mark_name "$2")
  update_mark_text "$2" >"$1/.$name.tmp" 2>/dev/null || { rm -f "$1/.$name.tmp"; return 1; }
  mv -f "$1/.$name.tmp" "$1/$name" 2>/dev/null || { rm -f "$1/.$name.tmp"; return 1; }
}

# $1=動いている側の値 $2=いまの値。同じなら0、違えば1、どちらかが空で比べられなければ2
compare_values() {
  [ -n "$1" ] && [ -n "$2" ] || return 2
  [ "$1" = "$2" ]
}

# $1=状態ディレクトリ $2=deploy/mirakc/。記録がなければ2
compare_files() {
  recorded="$1/mirakc-a.files-hash"
  [ -f "$recorded" ] || return 2
  current=$(dir_fingerprint "$2") || return 2
  [ "$(cat "$recorded")" = "$current" ]
}

# $1=状態ディレクトリ $2=deploy/mirakc/
record_files_baseline() {
  mkdir -p "$1"
  chmod 700 "$1" 2>/dev/null || true
  dir_fingerprint "$2" >"$1/mirakc-a.files-hash.tmp" || return 1
  mv "$1/mirakc-a.files-hash.tmp" "$1/mirakc-a.files-hash"
}

# $1=基準のイメージの指紋 $2=ビルドしたイメージの指紋 $3=動いている定義のハッシュ $4=いまの定義のハッシュ
# $5=deploy/mirakc/ $6=状態ディレクトリ
a_change_report() {
  rc=0
  compare_values "$1" "$2" || rc=$?
  case "$rc" in 1) echo 'changed:image' ;; 2) echo 'unknown:image' ;; esac
  rc=0
  compare_values "$3" "$4" || rc=$?
  case "$rc" in 1) echo 'changed:definition' ;; 2) echo 'unknown:definition' ;; esac
  rc=0
  compare_files "$6" "$5" || rc=$?
  case "$rc" in 1) echo 'changed:files' ;; 2) echo 'unknown:files' ;; esac
  return 0
}

# 標準入力の /api/timeshift の応答から「録画中の数 局の数」を出す（jqがなくても動く）
timeshift_summary() {
  compact=$(tr -d ' \n\r\t')
  total=$(printf '%s' "$compact" | grep -o '"numRecords":' | wc -l | tr -d ' ')
  recording=$(printf '%s' "$compact" | grep -o '"recording":true' | wc -l | tr -d ' ')
  printf '%s %s\n' "$recording" "$total"
}

# JSONの配列（mirakcの /api/timeshift の応答）を1つにまとめる。引数ごとに1つの配列。空の配列と空の引数は飛ばす。
# チューナー別のmirakcの形で、チューナー別のmirakcごとの応答をまとめるのに使う（docs/design/timeshift-hot-change.md §4.11）
merge_json_arrays() {
  merged=''
  for body in "$@"; do
    inner=$(printf '%s' "$body" | tr -d '\n\r' | sed -e 's/^[[:space:]]*\[//' -e 's/\][[:space:]]*$//')
    case "$inner" in
      '' | *[![:space:]]*) ;;
      *) inner='' ;;
    esac
    [ -n "$inner" ] || continue
    if [ -z "$merged" ]; then merged=$inner; else merged="$merged,$inner"; fi
  done
  printf '[%s]\n' "$merged"
}

# 管理コマンドtimeshift checkの1行目（「録画中の数 局の数 放送休止で止まっている数」）の形か
break_summary_valid() {
  case "$1" in
    '' | *[!0-9' ']* | *'  '* | ' '* | *' ') return 1 ;;
  esac
  # shellcheck disable=SC2086 # 空白で3つに分けて数える（直前のcaseで、数字と単一の空白だけに絞ってある）
  set -- $1
  [ "$#" -eq 3 ]
}

# $1=プロファイル名 $2=.envのパス。COMPOSE_PROFILES（環境変数が先、なければ .env）に含まれるか
profiles_include() {
  value="${COMPOSE_PROFILES-}"
  if [ -z "$value" ] && [ -f "$2" ]; then
    value=$(sed -n 's/^COMPOSE_PROFILES=//p' "$2" | tail -n 1 | tr -d "\"'")
  fi
  case ",$value," in
    *",$1,"* | *',*,'*) return 0 ;;
  esac
  return 1
}

# データの置き場（ホスト側）。$1=.env。compose.ymlの既定と同じ決め方（環境変数、.env、/var/lib/mirune の順）
data_dir() {
  _data=${MIRUNE_DATA_DIR-}
  if [ -z "$_data" ] && [ -f "$1" ]; then _data=$(sed -n 's/^MIRUNE_DATA_DIR=//p' "$1" | tail -n 1 | tr -d "\"'"); fi
  printf '%s\n' "${_data:-/var/lib/mirune}"
}

# 廃止したLAN越しのカードリーダーの待機のサービス（インストーラーが削除する。docs/design/tuner-pc-decode.md §5.3）
CARD_USBIP_UNIT=/etc/systemd/system/mirune-card-usbip.service

# 音声の文字起こし（asr）のモデルの置き場（ホスト側）。$1=.env。compose.ymlの既定と同じ決め方（DBの置き場、なければデータの置き場の下）
asr_models_dir() {
  _db=${MIRUNE_DB_DIR-}
  _data=${MIRUNE_DATA_DIR-}
  if [ -f "$1" ]; then
    [ -n "$_db" ] || _db=$(sed -n 's/^MIRUNE_DB_DIR=//p' "$1" | tail -n 1 | tr -d "\"'")
    [ -n "$_data" ] || _data=$(sed -n 's/^MIRUNE_DATA_DIR=//p' "$1" | tail -n 1 | tr -d "\"'")
  fi
  printf '%s/asr-models\n' "${_db:-${_data:-/var/lib/mirune}}"
}

# 再作成されるサービス（worker）の判定。Composeが「作り直す」と決める基準（動いているコンテナのイメージIDと
# ビルドしたイメージのID、config-hash）と同じものを比べる。
# $1=動いているコンテナのイメージID $2=ビルドしたイメージのID $3=動いている定義のハッシュ $4=いまの定義のハッシュ
# 再作成される=0、変わらない=1、調べられない項目があって変わらないと言い切れない=2（呼び出し側は作り直すとみなす）
service_will_recreate() {
  unknown=0
  if [ -n "$1" ] && [ -n "$2" ]; then
    [ "$1" = "$2" ] || return 0
  else
    unknown=1
  fi
  if [ -n "$3" ] && [ -n "$4" ]; then
    [ "$3" = "$4" ] || return 0
  else
    unknown=1
  fi
  [ "$unknown" -eq 0 ] || return 2
  return 1
}

# --- 古いイメージとビルドの作り置きの片づけ（docs/design/installer.md §5.1） ---------------------

# $1=KB。容量を「31.2 GB」「850 MB」の形で出す（1 GB未満はMB）
format_kb() {
  awk -v kb="$1" 'BEGIN {
    if (kb >= 1048576) printf "%.1f GB", kb / 1048576
    else if (kb >= 1024) printf "%d MB", kb / 1024
    else printf "%d KB", kb
  }'
}

# $1=ディレクトリ。そのディレクトリのあるディスクの空き（KB）。調べられなければ空
dir_avail_kb() {
  [ -n "$1" ] && [ -d "$1" ] || return 0
  df -Pk "$1" 2>/dev/null </dev/null | awk 'NR == 2 && $4 ~ /^[0-9]+$/ { print $4 }' || true
}

# $1=docker system dfの表示の大きさ（「40.24GB」「618.5kB」「4B」。Dockerは1000倍ごとの単位）。KBで出す。読めなければ空
size_to_kb() {
  printf '%s\n' "$1" | awk '{
    if (match($0, /^[0-9]+(\.[0-9]+)?/) == 0) exit
    n = substr($0, 1, RLENGTH) + 0
    u = substr($0, RLENGTH + 1)
    if (u == "B") m = 1
    else if (u == "kB" || u == "KB") m = 1e3
    else if (u == "MB") m = 1e6
    else if (u == "GB") m = 1e9
    else if (u == "TB") m = 1e12
    else exit
    printf "%d\n", n * m / 1024
  }'
}

# $1=種類（Images・Build Cache） $2=列（Size・Reclaimable）。docker system dfの値をKBで出す。読めなければ空
docker_df_kb() {
  _dk=$(docker system df --format '{{.Type}}|{{.Size}}|{{.Reclaimable}}' 2>/dev/null </dev/null |
    awk -F'|' -v t="$1" -v c="$2" '$1 == t { v = (c == "Size") ? $2 : $3; split(v, a, " "); print a[1]; exit }' || true)
  [ -n "$_dk" ] || return 0
  size_to_kb "$_dk"
}

# $1=改行区切りの一覧 $2=探す行。一覧にあれば0
list_has() {
  printf '%s\n' "$1" | grep -qxF -- "$2"
}

# --- 画面の口（docs/design/plain-server.md §10） ------------------------------------

# webのコンテナの、ホスト側の待ち受け（例 0.0.0.0:8730、127.0.0.1:3000）。なければ空
web_binding() {
  _cid=$(compose ps -q web 2>/dev/null | head -n 1 || true)
  [ -n "$_cid" ] || return 0
  docker port "$_cid" 3000/tcp 2>/dev/null </dev/null | grep -E '^[0-9.]+:[0-9]+$' | head -n 1 || true
}

# このマシンのLANのアドレス（IPv4）。分からなければ空
lan_ipv4() {
  _a=$(ip -4 route get 192.0.2.1 2>/dev/null </dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n 1)
  [ -n "$_a" ] || _a=$(hostname -I 2>/dev/null </dev/null | awk '{ print $1 }')
  case "$_a" in
    127.*) _a='' ;;
  esac
  printf '%s' "$_a"
}

# $@=tailscaleの引数。そのまま、だめなら（root以外）sudoで実行する。sudoはパスワードを聞ける端末のときだけ
tailscale_priv() {
  if tailscale "$@" >/dev/null 2>&1 </dev/null; then return 0; fi
  [ "$(id -u)" -ne 0 ] || return 1
  command -v sudo >/dev/null 2>&1 || return 1
  if sudo -n true 2>/dev/null </dev/null; then sudo tailscale "$@" >/dev/null 2>&1 </dev/null; return $?; fi
  [ -t 0 ] || return 1
  say "tailscale serveの向け先を替えるため、sudoのパスワードを確認します。"
  sudo tailscale "$@" >/dev/null 2>&1
}

# $1=作り直す前の口 $2=作り直したあとの口。変わっていれば知らせ、tailscale serveの向け先を新しいポートに替える
follow_web_binding() {
  _before=$1 _after=$2
  [ -n "$_before" ] && [ -n "$_after" ] && [ "$_before" != "$_after" ] || return 0
  _old_port=${_before##*:}
  _new_port=${_after##*:}
  say ''
  say "画面の口が変更されました（${_before} → ${_after}）。ログインはありません。"
  case "$_after" in
    0.0.0.0:*)
      _ip=$(lan_ipv4)
      say "LANのPC・スマホから http://${_ip:-<このマシンのアドレス>}:${_new_port}/ でアクセスできます。"
      ;;
  esac
  [ "$_old_port" != "$_new_port" ] || return 0
  if command -v tailscale >/dev/null 2>&1; then
    _served=$(tailscale serve status 2>/dev/null </dev/null || true)
    case "$_served" in
      *"127.0.0.1:${_old_port}"*)
        if tailscale_priv serve --bg --https=443 "http://127.0.0.1:${_new_port}"; then
          say "tailscale serveの向け先を、http://127.0.0.1:${_old_port} から http://127.0.0.1:${_new_port} に替えました（同じhttpsのアドレスでアクセスできます）。"
        else
          warn "tailscale serveの向け先を替えられませんでした。次を実行してください：sudo tailscale serve --bg --https=443 http://127.0.0.1:${_new_port}"
        fi
        ;;
    esac
  fi
}

# メモリとCPUの上限を、このマシンの大きさから決めて .env に書く。$1=.env
# 入っている値（利用者が変えたもの、上限なしの0）は変えない。大きさが分からないものは書かない（composeの既定のまま）
#   worker  メモリの6割。変換・再生・CM解析
#   web     メモリの2割（1〜4GB）
#   asr     メモリの半分（8GBまで）、CPUの半分（1コアより少なくしない）。音声の文字起こしを使うときだけ書く
ensure_resource_limits() {
  _mem_mb=$(awk '/^MemTotal:/ { print int($2 / 1024) }' "${INSTALL_MEMINFO:-/proc/meminfo}" 2>/dev/null || true)
  _cpus=$(nproc 2>/dev/null || true)
  if [ -n "$_mem_mb" ]; then
    _web=$((_mem_mb / 5))
    [ "$_web" -ge 1024 ] || _web=1024
    [ "$_web" -le 4096 ] || _web=4096
    _asr=$((_mem_mb / 2))
    [ "$_asr" -le 8192 ] || _asr=8192
    put_limit "$1" MIRUNE_WORKER_MEMORY "$((_mem_mb * 6 / 10))m"
    put_limit "$1" MIRUNE_WEB_MEMORY "${_web}m"
    if profiles_include asr "$1"; then put_limit "$1" MIRUNE_ASR_MEMORY "${_asr}m"; fi
  fi
  if [ -n "$_cpus" ] && profiles_include asr "$1"; then
    _half=$((_cpus / 2))
    [ "$_half" -ge 1 ] || _half=1
    put_limit "$1" MIRUNE_ASR_CPUS "$_half"
  fi
}

# $1=.env $2=キー $3=値。なければ足す（最初の1つの前に、説明の行を付ける）
put_limit() {
  if grep -q "^$2=" "$1" 2>/dev/null; then return 0; fi
  if ! grep -q '^# メモリとCPUの上限' "$1" 2>/dev/null; then
    printf '\n# メモリとCPUの上限（このマシンの大きさから自動で決定した値。変更してよい。メモリの0は上限なし）\n' >>"$1"
  fi
  printf '%s=%s\n' "$2" "$3" >>"$1"
}

# $1=.env。使われなくなった項目があれば知らせる（値は表示しない。警告にはしない）
note_obsolete_env() {
  [ -f "$1" ] || return 0
  _keys=$(grep -oE '^(MIRUNE_WEB_PORT|MIRUNE_PROXY_[A-Z]+|MIRUNE_DEV_USER)=' "$1" | sed 's/=$//' | tr '\n' ' ' || true)
  [ -n "${_keys% }" ] || return 0
  say "deploy/.envの次の項目は、使用されなくなりました。削除してかまいません：${_keys% }"
}

# --- 更新のコマンドとリリースの取得（docs/design/release-update.md §6） ---------------------------

# $1=.envのパス $2=鍵。最後の行の値（前後の引用符を外す）。ファイルか鍵がなければ空
dotenv_value() {
  [ -f "$1" ] || return 0
  sed -n "s/^$2=//p" "$1" | tail -n 1 | tr -d '\r' | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}

# $1=.envのパス $2=鍵。鍵の行があれば成功（値が空でも）
dotenv_has() {
  [ -f "$1" ] && grep -q "^$2=" "$1"
}

# $1=X.Y.Z $2=X.Y.Z。$1が古ければ-1、同じなら0、新しければ1を出す（数の大小で比べる）
version_cmp() {
  awk -v a="$1" -v b="$2" 'BEGIN {
    split(a, x, "."); split(b, y, ".")
    for (i = 1; i <= 3; i++) {
      if (x[i] + 0 < y[i] + 0) { print -1; exit }
      if (x[i] + 0 > y[i] + 0) { print 1; exit }
    }
    print 0
  }'
}

# $1=文字列。JSONの文字列（前後の引用符つき）にする。改行は\n、制御文字は落とす
json_string() {
  _js=$(printf '%s' "$1" | tr -d '\000-\010\013\014\016-\037' | tr '\t' ' ' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' |
    awk 'NR > 1 { printf "\\n" } { printf "%s", $0 }')
  printf '"%s"' "$_js"
}

# $1=ディレクトリ。その所有者（uid:gid）。読めなければ空
dir_owner() {
  ls -nd "$1" 2>/dev/null | awk '{ print $3 ":" $4 }'
}

# $1=所有者（uid:gid） $2=木 $3=木からの相対パスの一覧のファイル（1行に1つ）。一覧のパスと、そこまでのディレクトリの所有者を
# $1にする（リンクはリンク自体）。..を含む行は飛ばす。rootで展開したソースを、deploy/の所有者の持ち物に戻すのに使う
chown_listed_paths() {
  [ -f "$3" ] || return 0
  awk -F/ '{ p = ""; for (i = 1; i <= NF; i++) { if ($i == "" || $i == "." || $i == "..") next; p = (p == "" ? $i : p "/" $i); print p } }' \
    "$3" | LC_ALL=C sort -u | (cd "$2" && tr '\n' '\0' | xargs -0 chown -h "$1") 2>/dev/null || true
}

# --- 元のバージョンへの復元（docs/design/release-update.md §8） ---------------------------------
# 復元の記録は、update.shが書く previous-release（成功した更新の前の状態）か previous-release.new（失敗した更新の前の状態）。
# 1行1項目の「鍵=値」。self-update.sh --rollback と update.sh --rollback が読む

# $1=記録のファイル $2=鍵。最初の行の値。ファイルか鍵がなければ空
record_value() {
  [ -f "$1" ] || return 0
  sed -n "s/^$2=//p" "$1" | head -n 1 | tr -d '\r'
}

# $1=記録のファイル。この更新でマイグレーションを適用していた（データベースを戻す必要がある）なら成功。
# 適用の前の数があり、適用のあとの数がない（db-migrateの途中で停止した）か、増えていれば、適用していたとみなす
record_needs_database() {
  _rb=$(record_value "$1" migrations_before)
  case "$_rb" in '' | *[!0-9]*) return 1 ;; esac
  _ra=$(record_value "$1" migrations_after)
  case "$_ra" in
    '') return 0 ;;
    *[!0-9]*) return 0 ;;
  esac
  [ "$_ra" -gt "$_rb" ]
}

# $1=記録のファイル。復元に使用できる（ソースの位置があり、まだ復元しておらず、データベースを戻す必要があれば
# バックアップの名前がある）なら成功
record_restorable() {
  [ -f "$1" ] || return 1
  case "$(record_value "$1" source)" in git:?* | tar:?*) ;; *) return 1 ;; esac
  [ -z "$(record_value "$1" rolled_back_at)" ] || return 1
  if record_needs_database "$1"; then
    [ -n "$(record_value "$1" backup)" ] || return 1
  fi
  return 0
}

# --- 復元のためのイメージの控え（docs/design/release-update.md §8.3） -------------------------------
# 復元の記録の image=<composeのタグ> <イメージのID> のイメージ（mirakcを除く）に、控えのタグ <リポジトリ>:prev-<タグ>
# （例 mirune-web:prev-dev）を付ける。composeが参照するタグを作り直しても、元のイメージに名前が残り、更新の最後の整理と
# docker image prune（名前のないイメージのみ）で消えない。全録と予約・視聴用のmirakcのイメージは、復元で戻さないので扱わない

# $1=composeのタグ。控えのタグを出す。mirakcのイメージ、タグのない参照、形の違う参照、すでに控えのタグなら何も出さない
prev_image_tag() {
  case "$1" in *mirune-mirakc:* | *:prev-*) return 0 ;; esac
  printf '%s\n' "$1" | grep -Eqx '[A-Za-z0-9._/:-]+' || return 0
  _pit_repo=${1%:*}
  _pit_tag=${1##*:}
  # タグのない参照（ポート付きのレジストリの host:5000/repo を含む）は扱わない
  [ "$_pit_repo" != "$1" ] && [ -n "$_pit_tag" ] || return 0
  case "$_pit_tag" in */*) return 0 ;; esac
  printf '%s:prev-%s\n' "$_pit_repo" "$_pit_tag"
}

# $1=記録のファイル。image= の行のイメージのID（sha256:）を、1行に1つ出す
record_image_ids() {
  [ -f "$1" ] || return 0
  sed -n 's/^image=[^ ]* \(sha256:[0-9a-f][0-9a-f]*\)$/\1/p' "$1" | tr -d '\r' | sort -u
}

# $1=記録のファイル。控えのタグを、記録のイメージに付ける（付け直す）。前に別のイメージに付いていた同じ名前のタグは、
# 記録のイメージへ移る（前のイメージは名前を失うが、削除はしない。削除は更新の最後の整理が行う）。残っていないイメージは飛ばす
tag_record_images() {
  [ -f "$1" ] || return 0
  sed -n 's/^image=//p' "$1" | tr -d '\r' | while IFS=' ' read -r _tri_tag _tri_id; do
    _tri_prev=$(prev_image_tag "$_tri_tag")
    [ -n "$_tri_prev" ] || continue
    printf '%s\n' "$_tri_id" | grep -Eqx 'sha256:[0-9a-f]+' || continue
    docker image inspect --format '{{.Id}}' "$_tri_id" >/dev/null 2>&1 </dev/null || continue
    docker tag "$_tri_id" "$_tri_prev" >/dev/null 2>&1 </dev/null || true
  done
}

# $1=記録のファイル。復元で戻すイメージ（mirakcを除く）のうち、残っていないものの最初のcomposeのタグを出す。
# すべて残っていれば何も出さない
record_missing_image() {
  [ -f "$1" ] || return 0
  sed -n 's/^image=//p' "$1" | tr -d '\r' | while IFS=' ' read -r _rmi_tag _rmi_id; do
    [ -n "$_rmi_tag" ] || continue
    case "$_rmi_tag" in *mirune-mirakc:*) continue ;; esac
    if ! docker image inspect --format '{{.Id}}' "$_rmi_id" >/dev/null 2>&1 </dev/null; then
      printf '%s\n' "$_rmi_tag"
      break
    fi
  done
}
