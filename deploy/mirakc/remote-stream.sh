#!/bin/bash
# ネットワーク越しのチューナー（既存のMirakurun）から受ける受信コマンド。予約・視聴のmirakc Bのチューナーが
# これを使う（それ以外のチューナーはcurlをそのまま使う）。
#
#   mirune-remote-stream --url <MirakurunのURL> --priority <X-Mirakurun-Priority> --decode <0|1> \
#     --type {{{channel_type}}} --channel {{{channel}}} [--mirakc <このmirakcのURL>]
#
# --mirakc：このコマンドを動かしているmirakc（予約・視聴のmirakc B）のURL。付いていて、受ける電波に「番組情報の
# ジョブに受信は要らない」の印（workerが書くMIRUNE_EPG_DIRのno-receive/<型>_<物理チャンネル>。写す電波と飛ばす電波）が
# あれば、mirakcの/api/tunersで、この受信を使っているのが番組情報のジョブのみかを見る。ジョブのみの間は相手のマシンに
# つながない（ジョブは受信を数msで閉じ、このプロセスを止める。チューナーが1本の機器を、毎時何十回も開け閉めしない）。
# ほかの利用者（予約録画、ライブ視聴）がいれば、すぐにつなぐ。印がない、/api/tunersを読めないときも、つなぐ。
# mirakc 3.4.92は受信コマンドに利用者を渡さないので、こうして確かめる（docs/design/epg-sources.md §2.6）。
#
# --card は値を受けて使わない（mirakcの設定の受信コマンドに付いていても、受信が止まらないように）。
# 復号はチューナーのあるマシンで行う（docs/design/tuner-pc-decode.md §5.1、§7の2）。
#
# 今の受信コマンドと同じcurlをそのまま動かす（execで置き換わる。mirakcは受信を止めるとき、このプロセスを止める）。
set -u

url=''
priority='0'
decode='0'
type=''
channel=''
mirakc=''

die() {
  echo "mirune-remote-stream: $*" >&2
  exit 2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --url) url="${2-}"; shift 2 || die '--url needs a value' ;;
    --priority) priority="${2-}"; shift 2 || die '--priority needs a value' ;;
    --decode) decode="${2-}"; shift 2 || die '--decode needs a value' ;;
    --type) type="${2-}"; shift 2 || die '--type needs a value' ;;
    --channel) channel="${2-}"; shift 2 || die '--channel needs a value' ;;
    --card) shift 2 || die '--card needs a value' ;;
    --mirakc) mirakc="${2-}"; shift 2 || die '--mirakc needs a value' ;;
    *) die "unknown argument: $1" ;;
  esac
done

[ -n "$url" ] || die '--url is required'
[ -n "$type" ] || die '--type is required'
[ -n "$channel" ] || die '--channel is required'
case "$priority" in -[0-9]* | [0-9]*) ;; *) die "invalid priority: $priority" ;; esac
case "$decode" in 0 | 1) ;; *) die "invalid decode: $decode" ;; esac
# URLのパスに入れる値。Mirakurunの型とチャンネルは英数字と_のみ（例：GR 27、BS BS15_0）
case "$type" in *[!A-Za-z0-9]*) die "invalid type: $type" ;; esac
case "$channel" in *[!A-Za-z0-9_-]*) die "invalid channel: $channel" ;; esac

# この受信（mirakcが始めたこのプロセス）を使っているのが、番組情報のジョブのみか。
# shortcut: /api/tunersのJSONを文字の並びで見る（mirakc 3.4.92の形）。形が変わると当たらず、つなぐ。mirakcの版を上げるときに確かめる
epg_job_only() {
  "${MIRUNE_CURL:-curl}" -fsS --max-time 2 "${mirakc%/}/api/tuners" 2>/dev/null |
    grep -qF "\"pid\":$$,\"users\":[{\"id\":\"job:epg.update-schedules\",\"priority\":-1}]"
}

epg_dir="${MIRUNE_EPG_DIR:-/var/lib/mirakc/mirune-epg}"
if [ -n "$mirakc" ] && [ -f "$epg_dir/ready" ]; then
  # ジョブのみの間は待つ（ふつうは数msでmirakcに止められる）。予約録画や視聴がこの受信に相乗りしたら、抜けてつなぐ。
  # 印も確かめ直す（待つ間にworkerが受ける電波に変えたら、ジョブが受信を待ち続けないように）
  while [ -f "$epg_dir/no-receive/${type}_${channel}" ] && epg_job_only; do
    sleep "${MIRUNE_EPG_JOB_POLL:-0.2}"
  done
fi

url="${url%/}"
# 今の受信コマンド（packages/shared/src/mirakc/config.ts のtunerCommand）と同じ引数
curl_args=(
  -fsSN
  --connect-timeout "${MIRUNE_REMOTE_CONNECT_TIMEOUT:-5}"
  --speed-limit "${MIRUNE_REMOTE_SPEED_LIMIT:-262144}"
  --speed-time "${MIRUNE_REMOTE_SPEED_TIME:-20}"
  -H "X-Mirakurun-Priority: ${priority}"
)

exec "${MIRUNE_CURL:-curl}" "${curl_args[@]}" "${url}/api/channels/${type}/${channel}/stream?decode=${decode}"
