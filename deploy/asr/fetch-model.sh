#!/bin/sh
# model.lockのファイルを、帯域を絞って1つずつ取得する。
#   fetch-model.sh <model.lock> <置き場>
# - 置き場に大きさの合うファイルがあれば飛ばす。途中のファイル（<名前>.part）は続きから取る（curl -C -）。
# - 取り終えたら大きさとSHA-256を確かめ、合ったときだけ置き場へ移す（合わなければ.partを捨てる）。
# - 終了コード：0 済み、2 SHA-256か大きさが合わない、3 空きがない、4 つながらない・取得に失敗、5 lockが読めない。
# - 進み（済んだ大きさなど）はこのスクリプトでは出さない。呼び出し側（server.py）が置き場のファイルの大きさから数える。
# - 帯域は環境変数 MIRUNE_ASR_FETCH_RATE（curlの--limit-rateの形。既定4M＝4MB/秒）。
set -u
lock=${1:?lock}
dest=${2:?dest}
rate=${MIRUNE_ASR_FETCH_RATE:-4M}

[ -r "$lock" ] || { echo "lockが読めない: $lock" >&2; exit 5; }
mkdir -p "$dest" || exit 3

filesize() { wc -c <"$1" | tr -d ' '; }
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

# 必要な空き（まだ置いていないファイルの大きさの合計 − 取りかけの大きさ）が足りるか。KBで比べる
need=0
while read -r sum size name url; do
  case "$sum" in ''|'#'*) continue ;; esac
  [ "$(filesize "$dest/$name" 2>/dev/null || echo -1)" = "$size" ] && continue
  have=$(filesize "$dest/$name.part" 2>/dev/null || echo 0)
  need=$((need + size - have))
done <"$lock"
avail=$(df -Pk "$dest" | awk 'NR==2 {print $4}')
if [ $((need / 1024 + 1)) -gt "${avail:-0}" ]; then
  echo "空きが足りない（必要 ${need}バイト）" >&2
  exit 3
fi

while read -r sum size name url; do
  case "$sum" in ''|'#'*) continue ;; esac
  [ "$(filesize "$dest/$name" 2>/dev/null || echo -1)" = "$size" ] && continue
  part="$dest/$name.part"
  # 大きすぎる.partは続きに使えない
  if [ -f "$part" ] && [ "$(filesize "$part")" -gt "$size" ]; then rm -f "$part"; fi
  if [ ! -f "$part" ] || [ "$(filesize "$part")" -lt "$size" ]; then
    curl -fL --retry 2 --retry-delay 5 --connect-timeout 20 --limit-rate "$rate" -C - -o "$part" "$url" || { echo "取得に失敗: $name" >&2; exit 4; }
  fi
  if [ "$(filesize "$part")" != "$size" ] || [ "$(sha256 "$part")" != "$sum" ]; then
    rm -f "$part"
    echo "内容が合わない: $name" >&2
    exit 2
  fi
  mv -f "$part" "$dest/$name" || exit 3
done <"$lock"
exit 0
