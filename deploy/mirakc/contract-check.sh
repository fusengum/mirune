#!/bin/sh
# 有料の局をカードで確かめる（entrypoint が読み込む。POSIX sh）。docs/design/paid-channels-remote-card.md §2.2。
#
# 要求：状態ディレクトリの check-contract（id=<英数字とハイフン>）。coordinator は、受けた数秒分の放送を
# 状態ディレクトリの contract-<id>.ts に置いてから要求を置く。entrypoint が受けて消し、復号器
# （arib-b25-stream-test -v 1 -p 0）に通して、結果を contract.result に、復号器の出力を contract-<id>.out.ts に置く
# （coordinator が出力の暗号を数えて、カードで解けたかを決める。読んだら消す）。入力のファイルはここで消す。
#
# 復号器の統計のうち、局の番号と契約のないECMの数だけを結果に写す。カードを識別できる値（ATR、カードの番号）は
# 復号器も出さないが、出力そのものは捨て、結果にもログにも残さない。EMMの表示（-p）は止める。
# 復号器は契約のない局のみ統計を出す。カードがないときは
# 「B_CAS_CARD::init()」の失敗を出し、終了コードは0のまま。
#
# 結果（contract.result）：
#   id=<要求の id>
#   at=<epoch>
#   tool=1|0           復号器が使えたか
#   card=ok|error      error：カードを使えなかった（リーダーがない、カードが入っていないなど）
#   unpurchased=<局の番号>:<数>   契約のないECMがあった局ごとに 1 行
#
# 環境変数（テスト用の上書きを含む）：
#   STATE_DIR  状態ディレクトリ
#   B25_STREAM_TEST  復号器の実行ファイル（既定 arib-b25-stream-test）
#   CONTRACT_TIMEOUT  復号器を動かす上限の秒（既定 60）

B25_STREAM_TEST="${B25_STREAM_TEST:-arib-b25-stream-test}"
CONTRACT_TIMEOUT="${CONTRACT_TIMEOUT:-60}"

# id の要求を処理する。入力がなければ、結果は tool=1 card=error（確かめられなかった）
run_contract_check() {
  id="$1"
  input="$STATE_DIR/contract-$id.ts"
  output="$STATE_DIR/contract-$id.out.ts"
  tmp="$STATE_DIR/.contract.tmp"
  tool=1
  command -v "$B25_STREAM_TEST" >/dev/null 2>&1 || tool=0
  stats=""
  card=error
  if [ "$tool" = 1 ] && [ -f "$input" ]; then
    # 進み具合は行頭に戻る（\r）ので、行に分けてから見る
    stats="$(timeout "$CONTRACT_TIMEOUT" "$B25_STREAM_TEST" -v 1 -p 0 <"$input" 2>&1 >"$output" | tr '\r' '\n')" || true
    card=ok
    case "$stats" in *"B_CAS_CARD::init"* | *"create_b_cas_card"* | *"set_b_cas_card"*) card=error ;; esac
  fi
  rm -f "$input"
  {
    printf 'id=%s\nat=%s\ntool=%s\ncard=%s\n' "$id" "$(date +%s)" "$tool" "$card"
    # 「channel: <番号>」の次の「unpurchased ECM count: <数>」を組にする。ほかの行は写さない
    printf '%s\n' "$stats" | awk '
      /^[[:space:]]*channel:[[:space:]]*[0-9]+[[:space:]]*$/ { ch = $2; next }
      /^[[:space:]]*unpurchased ECM count:[[:space:]]*[0-9]+[[:space:]]*$/ {
        if (ch != "") printf "unpurchased=%s:%s\n", ch, $4
        ch = ""
      }'
  } >"$tmp" && mv -f "$tmp" "$STATE_DIR/contract.result"
  stats=""
}

# coordinator が置く要求（check-contract）を受ける。受けたら消し、裏で確かめる（entrypoint の見張りを止めない）。
# 確かめている間に届いた次の要求は、終わってから受ける
handle_contract_request() {
  [ -f "$STATE_DIR/check-contract" ] || return 0
  if [ -f "$STATE_DIR/.contract.running" ]; then
    # 前の確かめが動いている（上限の 2 倍を過ぎた印は、止まったものとして消す）
    started="$(cat "$STATE_DIR/.contract.running" 2>/dev/null || echo 0)"
    [ $(($(date +%s) - ${started:-0})) -gt $((CONTRACT_TIMEOUT * 2)) ] || return 0
  fi
  id="$(sed -n 's/^id=\([A-Za-z0-9-]\{1,64\}\)$/\1/p' "$STATE_DIR/check-contract" | head -n 1)"
  rm -f "$STATE_DIR/check-contract"
  [ -n "$id" ] || return 0
  date +%s >"$STATE_DIR/.contract.running"
  (
    run_contract_check "$id"
    rm -f "$STATE_DIR/.contract.running"
  ) &
}
