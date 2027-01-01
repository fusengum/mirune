#!/bin/sh
# このマシンのチューナーの一覧とチャンネルのスキャン（POSIX sh）。docs/design/isdb-scanner.md §2。
# ISDBScanner（tsukumijima/ISDBScanner）に任せ、ここは依頼の受け口と結果の置き場だけを持つ。
#
# 2つの使い方：
#   - entrypointが読み込み、coordinatorが状態ディレクトリに置く要求（isdb-scan）を受ける（handle_isdb_scan_request）
#   - インストーラーがスクリプトとして直に呼ぶ：scan.sh list|scan（結果は同じ置き場に置く。by=installer）
#
# 要求（isdb-scan）：id=<英数字とハイフン>、mode=list|scan、lnb=1（任意。BS・CSのアンテナへ給電する）。受けたら消す。
# インストーラーから直に呼ぶときは、環境変数ISDB_LNB=1で給電する。
# 結果（状態ディレクトリの isdb-scan.d/）：
#   result         id=、at=<epoch>、mode=、status=done|failed|timeout、by=web|installer。スキャンのときは gr=、bs=、cs=（局の数）
#   tuners.txt     isdb-scanner --list-tuners の出力（listのときと、スキャンの前に毎回取り直す）
#   Channels.json  スキャンの結果（ISDBScannerが出したもの）。できたときだけ置き換える
#   scan-result    Channels.json を作ったスキャンの result の写し（あとの list が result を上書きしても、いつ・誰が検出したかが残る）
#   log.txt        最後のスキャンの出力（調べるとき用）
# スキャンは裏で動かし（entrypointの見張りを止めない）、動いている間に届いた要求は受けない。ISDBScannerは失敗でも
# 終了コード0で終わることがあるので、成否は Channels.json ができたかで決める。
#
# 環境変数（試験で差し替える）：
#   STATE_DIR  状態ディレクトリ
#   ISDB_SCANNER  isdb-scannerの実行ファイル（既定 isdb-scanner）
#   ISDB_LIST_TIMEOUT  一覧の上限の秒（既定 30）
#   ISDB_SCAN_TIMEOUT  スキャンの上限の秒（既定 900）

ISDB_SCANNER="${ISDB_SCANNER:-isdb-scanner}"
ISDB_LIST_TIMEOUT="${ISDB_LIST_TIMEOUT:-30}"
ISDB_SCAN_TIMEOUT="${ISDB_SCAN_TIMEOUT:-900}"

isdb_log() {
  printf '%s mirune-entrypoint: %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$*" >&2
}

# 端末でないときに80桁で折り返したり色の符号を出したりしないように
isdb_run() {
  COLUMNS=500 NO_COLOR=1 TERM=dumb timeout "$@"
}

# 結果のファイルを書く（書きかけを読ませないよう、一時のファイルから移す）
isdb_write_result() {
  dir="$STATE_DIR/isdb-scan.d"
  mkdir -p "$dir"
  printf '%s\n' "$@" >"$dir/.result.tmp" && mv "$dir/.result.tmp" "$dir/result"
}

# Channels.json の放送の種類ごとの局の数（読めなければ0）
isdb_count() {
  jq -r --arg t "$2" '[.[$t][]?.services[]?] | length' "$1" 2>/dev/null || echo 0
}

# isdb_list <id> <by>：チューナーの一覧を取り直す（選局はしない）
isdb_list() {
  dir="$STATE_DIR/isdb-scan.d"
  mkdir -p "$dir"
  status=done
  isdb_run "$ISDB_LIST_TIMEOUT" "$ISDB_SCANNER" --list-tuners >"$dir/.tuners.tmp" 2>&1 </dev/null || status=$?
  case "$status" in
    done) mv "$dir/.tuners.tmp" "$dir/tuners.txt" ;;
    124) status=timeout; rm -f "$dir/.tuners.tmp" ;;
    *) status=failed; mv "$dir/.tuners.tmp" "$dir/tuners.txt" ;;
  esac
  isdb_write_result "id=$1" "at=$(date +%s)" "mode=list" "status=$status" "by=$2"
}

# isdb_scan <id> <by> [lnb]：チューナーの一覧を取り直してから、チャンネルをスキャンする。lnbが1ならアンテナへ給電する
isdb_scan() {
  dir="$STATE_DIR/isdb-scan.d"
  mkdir -p "$dir"
  isdb_run "$ISDB_LIST_TIMEOUT" "$ISDB_SCANNER" --list-tuners >"$dir/.tuners.tmp" 2>&1 </dev/null &&
    mv "$dir/.tuners.tmp" "$dir/tuners.txt"
  rm -f "$dir/.tuners.tmp"
  out="$dir/.out"
  rm -rf "$out"
  mkdir -p "$out"
  status=0
  if [ "${3-}" = 1 ]; then
    isdb_run "$ISDB_SCAN_TIMEOUT" "$ISDB_SCANNER" --lnb 15v "$out" >"$dir/log.txt" 2>&1 </dev/null || status=$?
  else
    isdb_run "$ISDB_SCAN_TIMEOUT" "$ISDB_SCANNER" "$out" >"$dir/log.txt" 2>&1 </dev/null || status=$?
  fi
  if [ "$status" = 124 ]; then
    result=timeout
  elif [ -f "$out/Channels.json" ] && jq -e 'type == "object"' "$out/Channels.json" >/dev/null 2>&1; then
    result=done
    mv "$out/Channels.json" "$dir/Channels.json"
  else
    result=failed
  fi
  rm -rf "$out"
  if [ "$result" = done ]; then
    isdb_write_result "id=$1" "at=$(date +%s)" "mode=scan" "status=done" "by=$2" \
      "gr=$(isdb_count "$dir/Channels.json" Terrestrial)" \
      "bs=$(isdb_count "$dir/Channels.json" BS)" \
      "cs=$(isdb_count "$dir/Channels.json" CS)"
    cp "$dir/result" "$dir/.scan-result.tmp" && mv "$dir/.scan-result.tmp" "$dir/scan-result"
  else
    isdb_write_result "id=$1" "at=$(date +%s)" "mode=scan" "status=$result" "by=$2"
  fi
  isdb_log "チャンネルのスキャン（$1）が終わった：$result"
}

# coordinatorが置く要求（isdb-scan）を受ける。listはその場で、scanは裏で動かす
handle_isdb_scan_request() {
  req="$STATE_DIR/isdb-scan"
  [ -f "$req" ] || return 0
  running="$STATE_DIR/.isdb-scan.running"
  if [ -f "$running" ]; then
    # 前のスキャンが動いている（上限を過ぎた印は、止まったものとして消す）
    started="$(cat "$running" 2>/dev/null || echo 0)"
    [ $(($(date +%s) - ${started:-0})) -gt $((ISDB_SCAN_TIMEOUT + 60)) ] || return 0
    rm -f "$running"
  fi
  id="$(sed -n 's/^id=\([A-Za-z0-9-]\{1,64\}\)$/\1/p' "$req" | head -n 1)"
  mode="$(sed -n 's/^mode=\([a-z]*\)$/\1/p' "$req" | head -n 1)"
  lnb="$(sed -n 's/^lnb=\(1\)$/\1/p' "$req" | head -n 1)"
  rm -f "$req"
  [ -n "$id" ] || return 0
  case "$mode" in list | scan) ;; *) return 0 ;; esac
  if [ "$mode" = list ]; then
    isdb_list "$id" web
    return 0
  fi
  date +%s >"$running"
  (
    isdb_scan "$id" web "$lnb"
    rm -f "$running"
  ) &
}

# インストーラーから直に呼ぶとき：scan.sh list|scan
case "${0##*/}" in
  scan.sh | mirune-isdb-scan)
    : "${STATE_DIR:=/var/lib/mirakc}"
    case "${1:-}" in
      list) isdb_list "installer-$(date +%s)" installer ;;
      scan) isdb_scan "installer-$(date +%s)" installer "${ISDB_LNB:-}" ;;
      *)
        echo "使い方: $0 list|scan" >&2
        exit 2
        ;;
    esac
    # 結果の状態を終了コードにする（done なら 0）
    grep -q '^status=done$' "$STATE_DIR/isdb-scan.d/result"
    ;;
esac
