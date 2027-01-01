#!/busybox/sh
# CIで、RUNの結果を使い回しながらイメージを作る（pushしない）。引数はkanikoにそのまま渡す。
#
# RUNの結果は$dirに1つずつ置かれる（kanikoのキャッシュ）。$dirはGitLabのcacheに入れ、keyを固定して毎回上書きする。
# 溜まり続けないよう、最後に、このビルドが使わなかったものを消す。使ったかは、ビルドの前に古くしておいた
# index.jsonのatime（読むと新しくなる）で見る。atimeを記録しないマシンでは、使ったものまで消えて次に作り直すだけ
set -eu

dir=$CI_PROJECT_DIR/.cache/kaniko
start=$CI_PROJECT_DIR/.cache/kaniko-start
mkdir -p "$dir"
find "$dir" -name index.json -exec touch -a -d '2000-01-01 00:00:00' {} +
touch "$start"

# 2週間たった結果は使わない（kanikoの既定）。aptなどの取得が今も通ることを、ときどき確かめるため
/kaniko/executor "$@" --no-push --skip-unused-stages --snapshot-mode=redo --use-new-run \
  --cache=true --cache-repo="oci:$dir/layer"

for layer in "$dir"/layer:*; do
  [ -e "$layer/index.json" ] || continue
  if [ "$layer/index.json" -nt "$start" ]; then
    # 作り直したもの。前の中身が残っていれば消す
    find "$layer" -type f ! -newer "$start" -exec rm -f {} +
  elif [ "$(stat -c %X "$layer/index.json")" -lt "$(stat -c %Y "$start")" ]; then
    rm -rf "$layer"
  else
    echo "使い回した：${layer##*/}"
  fi
done
rm -f "$start"
du -sh "$dir"
