#!/bin/sh
# コンテナの中で動かす確認（run.shが呼ぶ）。結果は /out に書く。
# 環境変数：CHECK_VENDOR（intelまたはamd。イメージが入れる）、CHECK_NODE（/dev/dri/renderD128など）
# 失敗しても止まらず、全部の項目を試して記録する。合成の短い映像だけを使い、録画や個人のデータには触れない。

OUT=${OUT:-/out}
WORK=${WORK:-/tmp/work}
NODE=${CHECK_NODE:-/dev/dri/renderD128}
VENDOR=${CHECK_VENDOR:-intel}
LIMIT=${CHECK_TIMEOUT:-300}
mkdir -p "$OUT/logs" "$WORK"
cd "$WORK" || exit 1
RESULTS=$OUT/results.tsv
printf 'name\texit\tseconds\toutput\n' >"$RESULTS"

if [ "$VENDOR" = intel ]; then ENC=qsvencc; else ENC=vceencc; fi

# run_test <名前> <コマンド...>：標準出力と標準エラーを logs/<名前>.log に残し、終了コードと秒数を results.tsv に足す
run_test() {
  _name=$1
  shift
  _log=$OUT/logs/$_name.log
  {
    printf '# command:'
    for _a in "$@"; do printf ' %s' "$_a"; done
    printf '\n'
  } >"$_log"
  _t0=$(date +%s)
  timeout "$LIMIT" "$@" >>"$_log" 2>&1
  _rc=$?
  _t1=$(date +%s)
  printf '# exit=%s\n' "$_rc" >>"$_log"
  LAST_RC=$_rc
  LAST_NAME=$_name
  printf '%s\t%s\t%s\t' "$_name" "$_rc" "$((_t1 - _t0))" >>"$RESULTS"
}

# 変換の結果（映像）を調べて、results.tsvの行を閉じる。ファイルがなければ「なし」
finish_with() {
  _f=$1
  if [ -s "$_f" ]; then
    _info=$(ffprobe -v error -select_streams v:0 -count_frames \
      -show_entries stream=codec_name,width,height,r_frame_rate,avg_frame_rate,nb_read_frames,start_time \
      -of csv=p=0 "$_f" 2>>"$OUT/logs/$LAST_NAME.log")
    _size=$(wc -c <"$_f" | tr -d ' ')
    printf '%s bytes=%s\n' "$_info" "$_size" >>"$RESULTS"
    ffprobe -v error -show_entries stream=index,codec_type,codec_name,start_time:format=start_time,duration \
      -of default=nw=1 "$_f" >"$OUT/logs/$LAST_NAME.probe.txt" 2>&1
  else
    printf '%s\n' no-output >>"$RESULTS"
  fi
  rm -f "$_f"
}

# 結果のファイルを使わない項目の行を閉じる
finish_plain() { printf '%s\n' - >>"$RESULTS"; }

section() { printf '\n== %s\n' "$1" >>"$OUT/summary.txt"; }

{
  echo "GPU確認 $(date -u +%Y-%m-%dT%H:%MZ)"
  echo "機種：$VENDOR  ノード：$NODE  変換の道具：$ENC"
} >"$OUT/summary.txt"

# --- 1. デバイスと道具 ---------------------------------------------------------
run_test 01_dri ls -l /dev/dri
finish_plain
run_test 02_vainfo vainfo --display drm --device "$NODE"
finish_plain
run_test 03_clinfo clinfo -l
finish_plain
run_test 04_versions sh -c "tsreplace --version; $ENC --version; ffmpeg -hide_banner -version | head -n 1; ffmpeg -hide_banner -encoders | grep -E 'vaapi|qsv|libx265'"
finish_plain
for opt in --check-hw --check-features --check-clinfo --check-environment --check-codecs; do
  run_test "05_${ENC}_${opt#--}" "$ENC" "$opt"
  finish_plain
done
if [ "$VENDOR" = amd ]; then
  # VCEEncCのバックエンドごと（LinuxはVA-APIを使う。AMFが使えるかも記録する）
  for backend in vaapi amf; do
    run_test "05_${ENC}_check-hw_$backend" "$ENC" --check-hw --backend "$backend"
    finish_plain
  done
fi

# --- 2. 合成の映像（放送に似せた、インターレースのMPEG2、1440x1080、約29.97fps、音声あり、6秒） --------------
run_test 10_make_source ffmpeg -hide_banner -y \
  -f lavfi -i "testsrc2=size=1440x1080:rate=60000/1001,interlace=scan=tff,format=yuv420p" \
  -f lavfi -i "sine=frequency=1000:sample_rate=48000" -t 6 \
  -c:v mpeg2video -flags +ilme+ildct -top 1 -b:v 12M -maxrate 12M -bufsize 4M \
  -c:a aac -b:a 128k -f mpegts src.ts
finish_plain
if [ ! -s src.ts ]; then
  echo "合成の映像を作成できなかったため、変換の試しは省きます" >>"$OUT/summary.txt"
fi

# --- 3. tsreplace＋変換の道具 ---------------------------------------------------
# 道具ごとの引数。画質は、同じ番組でNVENCのqvbr 36とビットレートがそろう値を探すため、数段階を試す
COMMON='--input-format mpegts --avsync forcecfr -c hevc --gop-len 90 --bframes 0 --output-format mpegts'
if [ "$VENDOR" = intel ]; then
  FIELD='--tff'
  Q='--icq 28'
  BWDIF='--vpp-bwdif mode=bob,order=tff'
  BOB='--vpp-deinterlace bob'
else
  # LinuxのAMDはVA-APIで動かす（AMFの部品は入れていない。既定のバックエンドはAMFを探して失敗する）
  FIELD='--interlace tff --backend vaapi'
  Q='--cqp 24:26:28'
  BWDIF='--vpp-bwdif mode=bob,order=tff'
  BOB='--vpp-yadif mode=bob_tff'
fi

# 一括：tsreplaceが映像だけを道具に渡し、結果を元のTSに戻す。$1=名前 $2=引数（-iと-oのあいだ）
batch() {
  _n=$1
  _args=$2
  # shellcheck disable=SC2086
  run_test "$_n" tsreplace -i src.ts -o "$_n.ts" -e "$ENC" -i - $_args -o -
  finish_with "$_n.ts"
}
# 2段階：道具が映像だけのファイルを作り、tsreplaceが置き換える
twostage() {
  _n=$1
  _args=$2
  # shellcheck disable=SC2086
  run_test "${_n}_encode" "$ENC" -i src.ts $_args -o "$_n.video.ts"
  if [ "$LAST_RC" -eq 0 ] && [ -s "$_n.video.ts" ]; then
    finish_plain
    run_test "${_n}_replace" tsreplace -i src.ts -r "$_n.video.ts" -o "$_n.ts"
    finish_with "$_n.ts"
  else
    finish_plain
  fi
  rm -f "$_n.video.ts"
}

if [ -s src.ts ]; then
  batch 20_batch_bwdif "$COMMON $FIELD $BWDIF $Q"
  batch 21_batch_bob "$COMMON $FIELD $BOB $Q"
  batch 22_batch_fps "$COMMON $FIELD $BWDIF $Q --fps 30000/1001"
  batch 23_batch_avsw "$COMMON $FIELD --avsw $BOB $Q"
  batch 24_batch_avhw "$COMMON $FIELD --avhw $BOB $Q"
  twostage 25_two_stage "$COMMON $FIELD $BWDIF $Q"
  if [ "$VENDOR" = amd ]; then
    # バックエンドを指定しないとき（AMFの部品がなくて失敗するはず。どう失敗するかを記録する）
    batch 26_batch_backend_default "$COMMON --interlace tff $BWDIF $Q"
    # 画質の指定の別の形（HEVCでqvbrが使えないとされているため）
    batch 28_batch_vbr_qvbr "$COMMON $FIELD $BWDIF --vbr 0 --qvbr-quality 28"
    # Mesaのrusticl（OpenCL）を有効にした場合。bwdifがOpenCLを要るかを見る
    (
      RUSTICL_ENABLE=radeonsi
      export RUSTICL_ENABLE
      batch 29_batch_bwdif_rusticl "$COMMON $FIELD $BWDIF $Q"
    )
    for v in 18:20:22 26:28:30 34:36:38; do
      batch "30_cqp_$(echo "$v" | tr ':' '_')" "$COMMON $FIELD $BOB --cqp $v"
    done
  else
    batch 26_batch_backend_qsv "$COMMON $FIELD --backend qsv $BWDIF $Q"
    batch 27_batch_qvbr "$COMMON $FIELD $BWDIF --qvbr 36 --maxbitrate 12000"
    for v in 20 28 36; do
      batch "30_icq_$v" "$COMMON $FIELD $BOB --icq $v"
    done
  fi
fi

# --- 4. ffmpegのVA-API（再生のトランスコードの候補） -----------------------------------
VA="-init_hw_device vaapi=va:$NODE -filter_hw_device va"
for codec in h264_vaapi hevc_vaapi; do
  # 合成の映像（プログレッシブ、1080p）を、各レート制御で
  for mode in "CQP -qp 25" "VBR -b:v 4M -maxrate 6M" "CBR -b:v 4M" "ICQ -global_quality 25" "QVBR -b:v 4M -global_quality 25"; do
    set -- $mode
    label="40_${codec}_$1"
    # shellcheck disable=SC2086
    run_test "$label" ffmpeg -hide_banner -y $VA \
      -f lavfi -i "testsrc2=size=1920x1080:rate=30000/1001" -t 4 \
      -vf "format=nv12,hwupload" -c:v "$codec" -rc_mode "$1" ${mode#"$1"} -g 90 -bf 0 -f null -
    finish_plain
  done
  if [ -s src.ts ]; then
    # インターレースのMPEG2を、GPUでインターレース解除（59.94fps）して720pにする（再生用の形）
    run_test "41_${codec}_deint_scale" ffmpeg -hide_banner -y \
      -hwaccel vaapi -hwaccel_device "$NODE" -hwaccel_output_format vaapi -i src.ts \
      -vf "deinterlace_vaapi=rate=field:auto=1,scale_vaapi=w=1280:h=720:format=nv12" \
      -c:v "$codec" -rc_mode VBR -b:v 3M -maxrate 4M -g 90 -bf 0 -f null -
    finish_plain
    # GPUでの読み取りに失敗するときの形（CPUで読み、CPUで解除し、GPUでエンコード）
    run_test "42_${codec}_cpu_deint" ffmpeg -hide_banner -y $VA -i src.ts \
      -vf "bwdif=mode=send_field:parity=tff,format=nv12,hwupload,scale_vaapi=w=1280:h=720" \
      -c:v "$codec" -rc_mode VBR -b:v 3M -maxrate 4M -g 90 -bf 0 -f null -
    finish_plain
  fi
done
# MPEG2のGPUでの読み取り（映像のデコードのみ）
if [ -s src.ts ]; then
  run_test 43_vaapi_mpeg2_decode ffmpeg -hide_banner -y -hwaccel vaapi -hwaccel_device "$NODE" -i src.ts -map 0:v:0 -f null -
  finish_plain
fi
# Intelは、ffmpegのQSVも試す
if [ "$VENDOR" = intel ]; then
  for codec in h264_qsv hevc_qsv; do
    run_test "44_${codec}" ffmpeg -hide_banner -y -init_hw_device "qsv=hw:hw_any" -filter_hw_device hw \
      -f lavfi -i "testsrc2=size=1920x1080:rate=30000/1001" -t 4 \
      -vf "format=nv12,hwupload=extra_hw_frames=64" -c:v "$codec" -global_quality 25 -g 90 -bf 0 -f null -
    finish_plain
  done
fi

# --- 5. まとめ ---------------------------------------------------------------
{
  section "結果（終了コードが0なら成功。出力は「映像の形式,幅,高さ,r_frame_rate,avg_frame_rate,start_time,読み取れたフレーム数 bytes=大きさ」）"
  awk -F'\t' 'NR == 1 { next } { printf "%-34s exit=%-4s %5ss  %s\n", $1, $2, $3, $4 }' "$RESULTS"
  section "成功と失敗の数"
  awk -F'\t' 'NR > 1 { if ($2 == 0) ok++; else ng++ } END { printf "成功 %d、失敗 %d\n", ok, ng }' "$RESULTS"
} >>"$OUT/summary.txt"
cat "$OUT/summary.txt"
# 結果の持ち主を、実行したユーザーに戻す（コンテナはrootで動いているため）
[ -z "${CHECK_OWNER:-}" ] || chown -R "$CHECK_OWNER" "$OUT" 2>/dev/null
exit 0
