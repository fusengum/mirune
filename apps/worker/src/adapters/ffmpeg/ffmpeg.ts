/**
 * ffmpegで録画のサムネイルを作り、映像のデコードエラーを数える。
 *
 * 呼び出す外部コマンドはffmpeg。
 *
 * @see docs/design/skeleton.md §4.3
 * @module
 */
import { runChecked, run } from '../process/run';

/** PMTが途中で変わる録画（マルチ編成の切り替え）を、バージョンをまたいで1本の映像・音声として読む（mpegtsの入力の前に置く） */
const MERGE_PMT = ['-merge_pmt_versions', '1'];

/** サムネイルの横幅。縦は映像の表示の比率で決まる */
const THUMBNAIL_WIDTH = 640;

/**
 * atSec秒の地点から1枚を選ぶffmpegの引数を作る（docs/design/skeleton.md §4.3の6）。位置の決め方は`thumbnailSeekSec`（shared/domain）。
 * 途中へ飛ぶと参照先のないフレームが灰色になるので、キーフレームだけを読む。
 * 暗転やつなぎの絵を避けるため、続く30枚（約45秒）から代表の1枚を選ぶ。
 * 放送は1440×1080に横を縮めているので、表示の比率に直して縮める。
 *
 * DR（放送画質）のまま残した番組（`keyframeOnly`）は、位置のキーフレームを1コマだけデコードする（docs/design/dr-store.md §4、D9）。
 *
 * @param input 入力の録画ファイル
 * @param output 出力のJPEGのパス
 * @param atSec 取る位置（秒）。負の値は0にする
 * @param keyframeOnly trueなら、代表の1枚を選ばずに、位置のキーフレーム1コマを使う
 * @returns ffmpegの引数
 */
export function thumbnailArgs(
  input: string,
  output: string,
  atSec: number,
  keyframeOnly = false,
): string[] {
  const at = Math.max(0, atSec);
  const pick = keyframeOnly ? '' : 'thumbnail=30,';
  return [
    '-v',
    'error',
    '-y',
    '-skip_frame',
    'nokey',
    '-ss',
    at.toFixed(2),
    ...MERGE_PMT,
    '-i',
    input,
    '-map',
    '0:v:0',
    '-vf',
    `${pick}scale=${THUMBNAIL_WIDTH}:trunc(${THUMBNAIL_WIDTH}/dar/2)*2,setsar=1`,
    '-frames:v',
    '1',
    '-q:v',
    '3',
    output,
  ];
}

/**
 * 録画のサムネイルを作る。
 *
 * @param ffmpeg ffmpegの実行ファイル
 * @param input 入力の録画ファイル
 * @param output 出力のJPEGのパス
 * @param atSec 取る位置（秒）
 * @param logFile ffmpegの標準エラーを残すファイル。省略すると残さない
 * @param keyframeOnly trueなら、位置のキーフレーム1コマを使う（{@link thumbnailArgs}）
 */
export async function thumbnail(
  ffmpeg: string,
  input: string,
  output: string,
  atSec: number,
  logFile?: string,
  keyframeOnly = false,
): Promise<void> {
  await runChecked({
    command: ffmpeg,
    args: thumbnailArgs(input, output, atSec, keyframeOnly),
    timeoutMs: 5 * 60_000,
    ...(logFile === undefined ? {} : { logFile }),
  });
}

/**
 * ffmpegの標準エラーの行が、映像のデコーダーのエラーかを判定する（`[hevc @ 0x…]`など。映像の指定`-map 0:v:0`でも、
 * 入力の読みの段階で音声のデコーダーの行（`[aac @ …] channel element 3.3 is not allocated`。元の放送の乱れ）が出ることがあるので、
 * 映像の行だけを数える）
 *
 * @param line 標準エラーの1行
 * @returns 映像のデコーダーのエラーならtrue
 */
export const isVideoDecodeErrorLine = (line: string): boolean =>
  /^\[(?:hevc|h264|mpeg2video|mpeg4|vp8|vp9|av1)\b/.test(line) ||
  /^Error while decoding stream #0:0\b/.test(line);

/**
 * 映像だけを全編デコードして、エラーの行を数える。`-map 0:v:0`で映像だけにするので、
 * 元の乱れ由来の音声のエラーは含まれない。時間がかかる（46分の番組で約10分）。
 *
 * @param ffmpeg ffmpegの実行ファイル
 * @param input 入力のファイル
 * @param logFile ffmpegの標準エラーを残すファイル。省略すると残さない
 * @returns 映像のデコーダーのエラーの行数
 * @throws ffmpegの終了コードが0でないとき
 */
export async function countVideoDecodeErrors(
  ffmpeg: string,
  input: string,
  logFile?: string,
): Promise<number> {
  let errors = 0;
  const result = await run({
    command: ffmpeg,
    args: ['-v', 'error', ...MERGE_PMT, '-i', input, '-map', '0:v:0', '-f', 'null', '-'],
    timeoutMs: 6 * 3_600_000,
    onStderrLine: (line) => {
      if (isVideoDecodeErrorLine(line)) errors += 1;
    },
    ...(logFile === undefined ? {} : { logFile }),
  });
  if (result.exitCode !== 0)
    throw new Error(`映像のデコード検査が終わらなかった（終了コード${result.exitCode}）`);
  return errors;
}
