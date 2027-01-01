#!/bin/bash
# mirakc B（予約・視聴）の番組情報のジョブ（update-schedules）のcommand。docs/design/epg-sources.md §2.2。
#
#   mirune-collect-eits [--sids=<sid>...] [--xsids=<sid>...]
#
# mirakcは電波ごとにBのチューナーで受信を始め、この標準入力にTSを流し、その電波の局のサービスIDを--sidsで渡す。
# 標準出力はmirakc-arib collect-eitsと同じ形（EITのセクションを1行ずつのJSON）。Miruneのworkerが書いた置き場
# （MIRUNE_EPG_DIR。既定はBの状態ディレクトリの下のmirune-epg）を見て、電波ごとに次のどれかを行う。
#   写す：copy/<今日の日付>/<sidsの組>.jsonl があれば、それを出して終わる（ネットワーク越しのマシンの番組情報。
#         受信したTSは読まない）
#   受ける：collect/<sidsの組> があれば、mirakc-arib collect-eitsを動かす（予約がある局など）
#   飛ばす：どちらもなければ、何も出さずに終わる（mirakcはその局の番組情報を今のまま残す）
# 写す・飛ばす電波では、Bのネットワーク越しのチューナーの受信コマンド（remote-stream.sh）が相手のマシンにつながない
# （workerが置く印no-receive/<型>_<物理チャンネル>を見る。docs/design/epg-sources.md §2.6）。
# 置き場にreadyがない（workerがまだ書いていない）ときは、すべての電波を受ける。
# sidsの組は、サービスIDを小さい順に「-」でつないだもの。日付は日本時間（コンテナのTZ）。
set -u

dir="${MIRUNE_EPG_DIR:-/var/lib/mirakc/mirune-epg}"
arib="${MIRUNE_MIRAKC_ARIB:-mirakc-arib}"

sids=()
args=()
for arg in "$@"; do
  case "$arg" in
    --sids=*) sids+=("${arg#--sids=}"); args+=("$arg") ;;
    --xsids=*) args+=("$arg") ;;
    *) echo "mirune-collect-eits: unknown argument: $arg" >&2; exit 2 ;;
  esac
done

collect() {
  # mirakcの既定のcommandと同じ（10分で打ち切る）
  exec timeout 600 "$arib" collect-eits "${args[@]}"
}

[ -f "$dir/ready" ] || collect

# 局ロゴの収集が、ジョブの合間にBの受信を始めないように、動いている印を残す（logos.ts）
touch "$dir/job-seen" 2>/dev/null || true

key=$(printf '%s\n' "${sids[@]}" | sort -n -u | paste -sd- -)
copy="$dir/copy/$(date +%Y-%m-%d)/$key.jsonl"
if [ -f "$copy" ]; then
  cat "$copy"
  exit 0
fi
[ -f "$dir/collect/$key" ] && collect
exit 0
