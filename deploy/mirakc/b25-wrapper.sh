#!/bin/sh
# 復号器（arib-b25-stream-test）の包み。同じカードを使うほかの処理を止めないようにする小さな包み（b25-select.so）を読み込ませて、本物を動かす
# （docs/design/paid-channels-remote-card.md §3.7）。名前と引数は本物と同じなので、mirakcのdecode-filter、受信コマンド、
# 有料の局の確かめは、arib-b25-stream-test を呼べばよい。本物の名前も同じなので、entrypointの
# stop_decoders（/procのcommで探す）も効く。
LD_PRELOAD="${MIRUNE_B25_SELECT_SO:-/usr/local/lib/mirune/b25-select.so}${LD_PRELOAD:+:$LD_PRELOAD}" \
  exec "${MIRUNE_B25_REAL:-/usr/local/lib/mirune/arib-b25-stream-test}" "$@"
