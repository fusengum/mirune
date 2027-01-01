#!/bin/sh
# カードリーダーの確認（entrypoint が読み込む。POSIX sh）。
# 初期設定ウィザードの「準備の確認」が、coordinator を通して頼む（docs/design/setup-wizard.md R13）。
#
# 要求：状態ディレクトリの check-card-reader（中身は id=<英数字とハイフン>）。entrypoint が受けて消し、
# 確かめた結果を card-reader.result に置く（coordinator が id を見て読む）。
# 確かめるのは 2 つのみ：リーダーが pcscd に見えているか（数と名前）、カードが差してあって応答があるか。
# カードの中身は読まない。ATR などカードを識別できる値は、結果にもログにも残さない
# （pcsc_scan の出力から、リーダーの名前と「カードの状態」の行だけを取り出し、出力そのものは捨てる）。
#
# 結果（card-reader.result）：
#   id=<要求の id>
#   at=<epoch>
#   tool=1|0           確かめる道具（pcsc_scan）が使えたか。0 なら結果は当てにならない
#   configured=1|0     カードリーダーのデバイスをこのコンテナに渡しているか（CARD_USB_DIR があるか）
#   readers=<数>
#   reader=<名前>      リーダーごとに 1 行（5 つまで）
#   card=none|absent|unresponsive|present
#                      none：リーダーがない／absent：差していない／unresponsive：差してあるが応答がない／present：応答がある
#
# 環境変数（テスト用の上書きを含む）：
#   STATE_DIR  状態ディレクトリ
#   CARD_USB_DIR  カードリーダーの USB デバイスの置き場（既定 /dev/bus/usb）
#   PCSC_SCAN  pcsc_scan の実行ファイル
#   PCSC_SCAN_SECONDS  pcsc_scan を動かす秒数（既定 3）
#   PCSCD  0 なら pcscd を持たない構成（予約・視聴の B）

CARD_USB_DIR="${CARD_USB_DIR:-/dev/bus/usb}"
PCSC_SCAN="${PCSC_SCAN:-pcsc_scan}"
PCSC_SCAN_SECONDS="${PCSC_SCAN_SECONDS:-3}"

# pcsc_scan を 1 回動かし、CR_COUNT（リーダーの数）、CR_NAMES（名前。改行区切り）、CR_CARD を決める
scan_card_reader() {
  out="$(timeout $((PCSC_SCAN_SECONDS + 5)) "$PCSC_SCAN" -n -t "$PCSC_SCAN_SECONDS" 2>/dev/null </dev/null)" || true
  CR_COUNT="$(printf '%s\n' "$out" | grep -c '^[0-9][0-9]*: ')" || true
  # 名前の後ろの「(製造番号) 00 00」（リーダーのシリアル番号と、スロットの番号）は記録しない。
  # Identive CLOUD 2700 Rの行は「0: Identive CLOUD 2700 R Smart Card Reader [CCID Interface] (<番号>) 00 00」
  CR_NAMES="$(printf '%s\n' "$out" | sed -n 's/^[0-9][0-9]*: //p' | tr -d '\000-\011\013-\037' |
    sed -e 's/ ([^)]*)//g' -e 's/\( [0-9][0-9]\)\{1,2\}$//' -e 's/ *$//' | head -n 5)"
  states="$(printf '%s\n' "$out" | grep 'Card state:')" || true
  out=""
  CR_CARD=none
  if [ "${CR_COUNT:-0}" -gt 0 ]; then
    CR_CARD=absent
    case "$states" in
      *"Card inserted"*)
        CR_CARD=present
        case "$states" in
          *"Card inserted"*"Unresponsive"* | *"Card inserted"*"Unpowered"*) CR_CARD=unresponsive ;;
        esac
        ;;
    esac
  fi
  states=""
}

# 結果を置く（書きかけを読まれないよう、別名に書いてから置き換える）
put_card_reader_result() {
  mv -f "$STATE_DIR/.card-reader.tmp" "$STATE_DIR/card-reader.result"
}

# 要求の id から結果を作る。リーダーが見えないときは pcscd を起動し直して（後から挿したリーダーを拾わないため）もう一度見る
check_card_reader() {
  id="$1"
  tool=1
  command -v "$PCSC_SCAN" >/dev/null 2>&1 || tool=0
  configured=1
  [ -d "$CARD_USB_DIR" ] || configured=0
  CR_COUNT=0
  CR_NAMES=""
  CR_CARD=none
  if [ "$tool" = 1 ] && [ "$configured" = 1 ]; then
    scan_card_reader
    if [ "$CR_COUNT" -eq 0 ]; then
      restart_pcscd
      scan_card_reader
    fi
  fi
  {
    printf 'id=%s\nat=%s\ntool=%s\nconfigured=%s\nreaders=%s\n' \
      "$id" "$(date +%s)" "$tool" "$configured" "$CR_COUNT"
    printf '%s\n' "$CR_NAMES" | while IFS= read -r name; do
      [ -n "$name" ] && printf 'reader=%s\n' "$name"
    done
    printf 'card=%s\n' "$CR_CARD"
  } >"$STATE_DIR/.card-reader.tmp" && put_card_reader_result
}

# coordinator が置く確認の要求（check-card-reader）を受ける。受けたら消してから確かめる
handle_card_reader_request() {
  [ -f "$STATE_DIR/check-card-reader" ] || return 0
  id="$(sed -n 's/^id=\([A-Za-z0-9-]\{1,64\}\)$/\1/p' "$STATE_DIR/check-card-reader" | head -n 1)"
  rm -f "$STATE_DIR/check-card-reader"
  [ -n "$id" ] || return 0
  if [ "${PCSCD:-1}" != 1 ]; then
    # pcscd を持たない構成（予約・視聴の B）。カードリーダーはここにない
    printf 'id=%s\nat=%s\ntool=1\nconfigured=0\nreaders=0\ncard=none\n' "$id" "$(date +%s)" \
      >"$STATE_DIR/.card-reader.tmp" && put_card_reader_result
    return 0
  fi
  check_card_reader "$id"
}
