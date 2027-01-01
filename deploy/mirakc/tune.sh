#!/bin/sh
# このマシンのチューナーの受信コマンド（mirakcのtunersのcommand。POSIX sh）。docs/design/isdb-scanner.md §1。
#   mirune-tune [--lnb] <デバイス> <放送の種類> <チャンネル>   例：mirune-tune /dev/pt3video2 GR 27
# --lnb：BS・CSを受けるとき、チューナーからアンテナへ15Vの電源を送る（テレビやブースターから給電していない家のため）
# 受信はrecisdb（kazuki0824/recisdb-rs）に任せ、ここは局の表の書き方をrecisdbの書き方に直すだけ：
# 地デジ「27」→「T27」。BS「BS15_0」とCS「CS2」はそのまま。復号はmirakcのdecode-filterで行うので、recisdbでは解かない。
# PT1・PT2・PT3のchardev版（/dev/pt1video*、/dev/pt3video*）は、recpt1で受ける（docs/design/isdb-scanner.md §10の9）。
# recisdb 1.3.2は--lnbがないと選局のたびにLNBの給電を切る要求を出し、pt1_drv・pt3_drvは使用中のBSのチューナーが
# 1本以下ならボード全体の給電を切る（ドライバーの設定lnb=1/2が効かず、地デジの選局でBSの録画の給電も切れる）。
#   RECISDB  recisdbの実行ファイル（試験で差し替える）
#   RECPT1   recpt1の実行ファイル（試験で差し替える）
lnb=''
if [ "${1-}" = --lnb ]; then
  shift
  # 地デジでは送らない（アンテナが別）
  [ "$2" = GR ] || lnb=1
fi
case "$1" in
  /dev/pt1video* | /dev/pt3video*)
    # recpt1は局の表の書き方（27、BS15_0、CS2）をそのまま受ける。録画時間「-」は止めるまで、出力「-」は標準出力
    if [ -n "$lnb" ]; then exec "${RECPT1:-recpt1}" --device "$1" --lnb 15 "$3" - -; fi
    exec "${RECPT1:-recpt1}" --device "$1" "$3" - -
    ;;
esac
case "$2" in
  GR) ch="T$3" ;;
  *) ch="$3" ;;
esac
if [ -n "$lnb" ]; then
  exec "${RECISDB:-recisdb}" tune --device "$1" --channel "$ch" --lnb 15v --no-decode -
fi
exec "${RECISDB:-recisdb}" tune --device "$1" --channel "$ch" --no-decode -
