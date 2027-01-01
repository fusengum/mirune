#!/usr/bin/env sh
# リリースの成果物を、タグの木から作る（docs/design/release-update.md §4.2）。
# GitLab CIとGitHub Actionsの両方が呼び出す。
#
#   scripts/release-assets.sh [--dry-run] [--out <出力先>] <タグ>
#
# 作るもの（出力先の既定はdist/release）：mirune-<版>.tar.gz、mirune-<版>.zip、release.json、SHA256SUMS。
# --dry-runは、同じ確認と作成を行い、何も残さない。
#
# 確認：タグが v+package.jsonのversion であること、CHANGELOG.mdにそのバージョンの節があること。
# 版の情報（package.json、CHANGELOG.md、設定、指紋の関数）は、作業中の木ではなくタグの木から読む。
#
# deploy/RELEASE（成果物にのみ入る）の置き場の名前は、CIの環境変数から埋める。
#   GitHub：GITHUB_REPOSITORY
#   GitLab：CI_SERVER_URL、CI_PROJECT_PATH
set -eu

fail() {
  printf 'release-assets: %s\n' "$*" >&2
  exit 1
}

script_dir=$(cd "$(dirname "$0")" && pwd)
dry_run=0
out=dist/release
tag=

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) dry_run=1 ;;
    --out)
      [ "$#" -ge 2 ] || fail '--outに出力先を指定してください'
      out=$2
      shift
      ;;
    -*) fail "不明な引数です：$1" ;;
    *)
      [ -z "$tag" ] || fail 'タグは1つだけ指定してください'
      tag=$1
      ;;
  esac
  shift
done
[ -n "$tag" ] || fail '使い方：release-assets.sh [--dry-run] [--out <出力先>] <タグ>'
printf '%s\n' "$tag" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$' || fail "タグは v<大>.<中>.<小> の形にします：$tag"
version=${tag#v}
name="mirune-$version"

if [ -n "${GITHUB_REPOSITORY:-}" ]; then
  provider=github
  repo=$GITHUB_REPOSITORY
  base_url=
elif [ -n "${CI_PROJECT_PATH:-}" ] && [ -n "${CI_SERVER_URL:-}" ]; then
  provider=gitlab
  repo=$CI_PROJECT_PATH
  base_url=$CI_SERVER_URL
else
  fail 'GITHUB_REPOSITORYか、CI_SERVER_URLとCI_PROJECT_PATHを設定してください'
fi

top=$(git rev-parse --show-toplevel) || fail 'gitの木の中で実行してください'
ref="refs/tags/$tag"
git -C "$top" rev-parse --verify --quiet "$ref^{commit}" >/dev/null || fail "タグがありません：$tag"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM
mkdir "$work/tree" "$work/out"

# tar.umaskは、実行する人の設定に左右されないように固定する
git_archive() {
  git -C "$top" -c tar.umask=0022 archive "$@"
}

git_archive --format=tar -o "$work/tree.tar" "$ref"
tar -xf "$work/tree.tar" -C "$work/tree"
tree=$work/tree

package_version=$(node -p 'require(process.argv[1]).version' "$tree/package.json")
[ "$package_version" = "$version" ] || fail "タグ（$tag）とpackage.jsonのversion（$package_version）が一致しません"
node "$script_dir/release-notes.mjs" --changelog "$tree/CHANGELOG.md" --before-update "$version" >"$work/before-update" ||
  fail 'CHANGELOG.mdを確認してください'

# 指紋は、更新コマンドと同じ関数で計算する
# shellcheck source=/dev/null
. "$tree/deploy/update/lib.sh"
mirakc_hash=$(mirakc_build_hash "$tree/deploy/mirakc") || fail 'deploy/mirakcの指紋を計算できません'
tuner_pc_hash=$(paths_fingerprint "$tree" deploy/mirakc deploy/tuner-pc) || fail 'チューナーPCの指紋を計算できません'
windows_hash=$(paths_fingerprint "$tree" deploy/windows) || fail 'deploy/windowsの指紋を計算できません'

printf 'version=%s\nprovider=%s\nrepo=%s\nbase_url=%s\n' "$version" "$provider" "$repo" "$base_url" >"$work/RELEASE"

for format in tar.gz zip; do
  git_archive --format="$format" \
    --prefix="$name/deploy/" --add-file="$work/RELEASE" \
    --prefix="$name/" -o "$work/out/$name.$format" "$ref"
done

VERSION=$version MIRAKC_HASH=$mirakc_hash TUNER_PC_HASH=$tuner_pc_hash WINDOWS_HASH=$windows_hash \
  CONFIG="$tree/scripts/release.config.json" BEFORE_UPDATE="$work/before-update" \
  node -e '
    const { readFileSync } = require("node:fs");
    const env = process.env;
    const { minUpdateFrom } = JSON.parse(readFileSync(env.CONFIG, "utf8"));
    if (!/^\d+\.\d+\.\d+$/.test(minUpdateFrom ?? "")) {
      console.error("release.config.jsonのminUpdateFromが不正です");
      process.exit(1);
    }
    const manifest = {
      version: env.VERSION,
      tag: `v${env.VERSION}`,
      minUpdateFrom,
      hashes: { mirakc: env.MIRAKC_HASH, tunerPc: env.TUNER_PC_HASH, windowsHost: env.WINDOWS_HASH },
      beforeUpdate: readFileSync(env.BEFORE_UPDATE, "utf8").trim(),
    };
    process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
  ' >"$work/out/release.json"

for file in "$name.tar.gz" "$name.zip" release.json; do
  printf '%s  %s\n' "$(hash_stdin <"$work/out/$file")" "$file"
done >"$work/out/SHA256SUMS"

if [ "$dry_run" -eq 1 ]; then
  printf '%s の成果物を作成できます（--dry-run）\n' "$tag"
  exit 0
fi

mkdir -p "$out"
cp "$work/out/$name.tar.gz" "$work/out/$name.zip" "$work/out/release.json" "$work/out/SHA256SUMS" "$out/"
printf '%s の成果物を作成しました：%s\n' "$tag" "$out"
