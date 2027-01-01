#!/bin/sh
# チューナーPCのmirakcの設定を、局の検出の結果から生成する（POSIX sh）。docs/design/tuner-pc-setup.md §5.2。
# mirakcのイメージにマウントして実行し、イメージのjqを使用する。
# 局の表記はpackages/sharedのphysicalChannelOf、チューナーの一覧の読み取りはparseTunerListと同じ規則にする。
#   入力：<状態ディレクトリ>/isdb-scan.d/ の Channels.json と tuners.txt
#   出力：<状態ディレクトリ>/next/ の config.yml と、reload（設定が現在のものと同じときは作成しない）
#   STATE_DIR     状態ディレクトリ（既定 /var/lib/mirakc）
#   TUNER_PC_LNB  1なら、BS・CSのアンテナへ給電する
#   TUNER_PC_DECODE  1なら、カードリーダーで復号する（decode-filter。docs/design/tuner-pc-decode.md §3.3）。
#                    コマンドはMiruneの本体の生成（packages/shared/src/mirakc/config.tsのDECODE_COMMAND）と同じにする
set -eu
umask 022

STATE_DIR=${STATE_DIR:-/var/lib/mirakc}
SCAN_DIR=$STATE_DIR/isdb-scan.d

channels=$(jq -r '
  def ch($t):
    if $t == "GR" then sub("T"; "")
    elif $t == "BS" then sub("/TS"; "_")
    else sub("ND"; "CS") | sub("CS0"; "CS") end;
  (["GR", .Terrestrial], ["BS", .BS], ["CS", .CS]) as [$t, $list]
  | ($list // [])[]
  | select((.services // []) | length > 0)
  | "  - name: \(.services[0].service_name | @json)\n    type: \($t)\n    channel: \(.physical_channel | ch($t) | @json)"
' "$SCAN_DIR/Channels.json")

# DVBのデバイスは最後の部分がどれもfrontend0になるので、アダプターの名前にする
tuners=$(jq -Rrn --arg lnb "${TUNER_PC_LNB:-0}" '
  reduce inputs as $line ({types: null, out: []};
    if ($line | test("^\\s*Available ISDB-")) then
      .types = (if ($line | contains("ISDB-T/ISDB-S")) then "[GR, BS, CS]"
        elif ($line | contains("ISDB-T ")) then "[GR]"
        elif ($line | contains("ISDB-S ")) then "[BS, CS]"
        else .types end)
    else
      ($line | [capture("^\\s+\\[(Chardev|V4L-DVB)\\]\\s+.+?\\s+\\((?<dev>/dev/[^\\s()]+)\\)\\s*(\\(Busy\\))?\\s*$")] | .[0]) as $m
      | if .types != null and $m != null and ($m.dev | test("^/dev/(dvb/adapter[0-9]+/frontend[0-9]+|[a-z][a-z0-9]*video[0-9]+)$")) then
          ($m.dev | sub("^/dev/(dvb/)?"; "") | sub("/frontend0$"; "") | sub("/"; "-")) as $name
          | (if $lnb == "1" then "mirune-tune --lnb " else "mirune-tune " end) as $cmd
          | .out += ["  - name: \($name | @json)\n    types: \(.types)\n    command: \("\($cmd)\($m.dev) {{{channel_type}}} {{{channel}}}" | @json)"]
        else . end
    end)
  | .out[]
' "$SCAN_DIR/tuners.txt")

[ -n "$channels" ] || { echo '受信できる局がありません。' >&2; exit 1; }
[ -n "$tuners" ] || { echo 'チューナーがありません。' >&2; exit 1; }

new=$STATE_DIR/.config.yml.new
{
  printf '%s\n' \
    'server:' \
    '  addrs:' \
    '    - http: 0.0.0.0:40772'
  # Miruneが更新の要否を判定するためのバージョンと指紋（/mirune/version.json。インストーラーが置く）。
  # 定義した場所がないと、mirakcは起動できないので、置いてあるときだけ書く（docs/design/release-update.md §10）
  if [ -f "$STATE_DIR/mirune/version.json" ]; then
    printf '%s\n' '  mounts:' '    /mirune:' "      path: $STATE_DIR/mirune"
  fi
  printf '%s\n' \
    'epg:' \
    '  cache-dir: /var/lib/mirakc/epg' \
    'channels:' \
    "$channels" \
    'tuners:' \
    "$tuners"
  if [ "${TUNER_PC_DECODE:-0}" = 1 ]; then
    printf '%s\n' \
      'filters:' \
      '  decode-filter:' \
      '    command: arib-b25-stream-test -v 0'
  fi
} >"$new"

rm -rf "${STATE_DIR:?}/next"
if cmp -s "$new" "$STATE_DIR/current/config.yml"; then
  rm -f "$new"
  exit 0
fi
mkdir -p "$STATE_DIR/next"
# 録画しないので空にする。ファイルがないと、entrypointは設定を使用しない
: >"$STATE_DIR/next/ring-plan.tsv"
mv "$new" "$STATE_DIR/next/config.yml"
: >"$STATE_DIR/reload"
