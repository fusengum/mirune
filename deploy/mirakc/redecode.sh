#!/bin/sh
# 暗号のまま録られた録画を、カードで解き直す（entrypoint が読み込む。POSIX sh）。
# docs/design/paid-channels-remote-card.md §6。
#
# 要求：状態ディレクトリの redecode（id=<英数字とハイフン>）。worker（変換のジョブ）は、状態ディレクトリに名前付きパイプ
# redecode-<id>.in と redecode-<id>.out を作ってから要求を置く。entrypoint が受けて要求を消し（受けた合図）、復号器
# （arib-b25-stream-test -v 0）に in を読ませ、out へ書かせる。録画のデータはパイプを流れるのみで、状態ディレクトリにも
# このコンテナにも置かない（保存先も作業領域も、このコンテナにはマウントしない）。パイプを作るのも消すのも worker。
#
# 1本ずつ動かす（動いている間に届いた要求は受けない。全録の受信と同じカードを使うため）。流す速さは worker が抑える。
# 使うカードリーダーは、全録の復号と同じ（pcscdに見えている最初のリーダー。b25-wrapper.sh）。
# 解けたかどうかは worker が出力を検査して決める（契約のない局は、暗号のまま同じ大きさで出てくる）。
# 復号器の出力（標準エラー）は、カードを使えなかったことを示す行があるかを見るのみで、ログにも残さない。
#
# 環境変数（テスト用の上書きを含む）：
#   STATE_DIR  状態ディレクトリ
#   B25_STREAM_TEST  復号器の実行ファイル（既定 arib-b25-stream-test）
#   REDECODE_TIMEOUT  復号器を動かす上限の秒（既定 14400。worker が止まってパイプが開かれないままのときの歯止め）

B25_STREAM_TEST="${B25_STREAM_TEST:-arib-b25-stream-test}"
REDECODE_TIMEOUT="${REDECODE_TIMEOUT:-14400}"

redecode_log() {
  printf '%s mirune-entrypoint: %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$*" >&2
}

run_redecode() {
  id="$1"
  in="$STATE_DIR/redecode-$id.in"
  out="$STATE_DIR/redecode-$id.out"
  if [ ! -p "$in" ] || [ ! -p "$out" ]; then
    redecode_log "解き直しの要求（$id）にパイプがない。何もしない"
    return 0
  fi
  if ! command -v "$B25_STREAM_TEST" >/dev/null 2>&1; then
    redecode_log "解き直し（$id）：復号器がない"
    # 相手（worker）がパイプを開いたまま待ち続けないよう、開いてすぐ閉じる
    timeout 60 sh -c ': <"$0" >"$1"' "$in" "$out" 2>/dev/null
    return 0
  fi
  # パイプを開くところから上限の中に入れる（相手が開かなければ、開くところで止まるため）。CPU は全録に譲る
  err="$(nice -n 10 timeout "$REDECODE_TIMEOUT" sh -c 'exec "$0" -v 0 <"$1" >"$2"' "$B25_STREAM_TEST" "$in" "$out" 2>&1)"
  status=$?
  case "$err" in
    *"B_CAS_CARD::init"* | *"create_b_cas_card"* | *"set_b_cas_card"*)
      redecode_log "解き直し（$id）：カードを使えなかった" ;;
    *) redecode_log "解き直し（$id）が終わった status=$status" ;;
  esac
  err=""
}

# worker が置く要求（redecode）を受ける。受けたら消し、裏で動かす（entrypoint の見張りを止めない）
handle_redecode_request() {
  [ -f "$STATE_DIR/redecode" ] || return 0
  if [ -f "$STATE_DIR/.redecode.running" ]; then
    # 前の解き直しが動いている（上限を過ぎた印は、止まったものとして消す）
    started="$(cat "$STATE_DIR/.redecode.running" 2>/dev/null || echo 0)"
    [ $(($(date +%s) - ${started:-0})) -gt $((REDECODE_TIMEOUT + 60)) ] || return 0
  fi
  id="$(sed -n 's/^id=\([A-Za-z0-9-]\{1,64\}\)$/\1/p' "$STATE_DIR/redecode" | head -n 1)"
  rm -f "$STATE_DIR/redecode"
  [ -n "$id" ] || return 0
  date +%s >"$STATE_DIR/.redecode.running"
  (
    run_redecode "$id"
    rm -f "$STATE_DIR/.redecode.running"
  ) &
}
