#!/bin/sh
# タグのコミットが既定のブランチ（main）に入っていて、そのコミットのmainのCIが通っていることを確かめる（GitLab CIのrelease-check）。
# タグのパイプラインは試験を流し直さないので、試験の済んだコミットに限ってリリースする（docs/development.md「タグからリリースの公開まで」）。
#
# 環境変数（GitLab CIが渡す）：CI_COMMIT_SHA、CI_DEFAULT_BRANCH、CI_API_V4_URL、CI_PROJECT_ID、CI_JOB_TOKEN
# mainのCIの結果は、パイプラインのAPIで読む。ジョブのトークンで読めないGitLabでは、mainに入っていることのみを確かめ、その旨を出力する
set -eu

sha=${CI_COMMIT_SHA:?CI_COMMIT_SHA がない}
branch=${CI_DEFAULT_BRANCH:-main}

git fetch --quiet --no-tags --depth=200 origin "+refs/heads/$branch:refs/remotes/origin/$branch"
if ! git merge-base --is-ancestor "$sha" "origin/$branch"; then
  echo "タグのコミット $sha は $branch に入っていません。$branch にマージしたコミットにタグを打ってください" >&2
  exit 1
fi
echo "タグのコミットは $branch に入っています"

if [ -z "${CI_API_V4_URL:-}" ] || [ -z "${CI_PROJECT_ID:-}" ] || [ -z "${CI_JOB_TOKEN:-}" ]; then
  echo "パイプラインのAPIの情報がないので、$branch のCIの結果は確かめません"
  exit 0
fi

body=$(mktemp)
trap 'rm -f "$body"' EXIT
code=$(curl --silent --show-error --output "$body" --write-out '%{http_code}' \
  --header "JOB-TOKEN: $CI_JOB_TOKEN" \
  "$CI_API_V4_URL/projects/$CI_PROJECT_ID/pipelines?sha=$sha&ref=$branch&status=success&per_page=1") || code=000

case "$code" in
  200)
    if node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(Array.isArray(d)&&d.length>0?0:1)' "$body"; then
      echo "$branch のCIは、このコミットで通っています"
    else
      echo "$branch のCIが、このコミットで通っていません。$branch のパイプラインが通ってから、タグを打ち直してください" >&2
      exit 1
    fi
    ;;
  401 | 403 | 404)
    echo "ジョブのトークンでパイプラインのAPIを読めません（HTTP $code）。$branch に入っていることのみを確かめました"
    ;;
  *)
    echo "パイプラインのAPIの応答が想定外です（HTTP $code）" >&2
    exit 1
    ;;
esac
