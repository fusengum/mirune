#!/bin/sh
# mirakc A・B のコンテナの healthcheck（compose の healthcheck が呼ぶ）。
# チューナー別のmirakcの形（状態ディレクトリに layout.tsv がある。docs/design/timeshift-hot-change.md §4.11）なら、チューナー別のmirakcごとのポートの
# mirakc がすべて応えるかを確かめる（チューナー別のmirakcが 0 なら健康とみなす）。なければ $1 のポート（A は 40772、B は 40773）を確かめる。
#   STATE_DIR  状態ディレクトリ（既定 /var/lib/mirakc）
#   CURL       curl の実行ファイル（試験用の差し替え）

STATE_DIR="${STATE_DIR:-/var/lib/mirakc}"
CURL="${CURL:-curl}"
PORT="${1:-40772}"
TAB="$(printf '\t')"

probe() {
  "$CURL" -fsS --max-time 4 "http://127.0.0.1:$1/api/version" >/dev/null 2>&1
}

if [ -f "$STATE_DIR/layout.tsv" ]; then
  status=0
  while IFS="$TAB" read -r name port _rest; do
    [ -n "$name" ] || continue
    case "$port" in
      '' | *[!0-9]*) continue ;;
    esac
    if ! probe "$port"; then
      echo "チューナー別のmirakc $name（ポート $port）が応えない" >&2
      status=1
    fi
  done <"$STATE_DIR/layout.tsv"
  exit "$status"
fi
probe "$PORT"
