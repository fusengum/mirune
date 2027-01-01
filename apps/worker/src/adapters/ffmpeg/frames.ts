/**
 * CMスキップのロゴ作りで使うffmpegの引数。
 *
 * - 候補の場面：標準入力に流した録画の一部から、最初のIフレームを1枚、符号化の大きさのままJPEGにする
 * - 矩形の切り出し：録画全体のIフレームだけ（読み取れなければ全フレーム）を復号し、矩形とその1画素外側だけを、色差を画素ごとに持つ形
 *   （yuv444p）の生の画素で標準出力に流す
 * - ロゴの絵：生の画素（yuv444p）を拡大してPNGにする
 * - 確かめのサムネイル：取り出した録画の決めた秒の1枚を、表示の比率に直して縮めたJPEGにする
 *
 * 呼び出す外部コマンドはffmpeg。引数だけを組み、起動は呼び出し側が行う。
 *
 * @see docs/design/cm-detection.md §4.3
 * @see docs/design/cm-detection.md §4.4
 * @see docs/design/cm-detection.md §4.13
 * @module
 */
import type { LogoRect } from '@mirune/shared/domain';

/**
 * 標準入力の録画の一部から、最初のIフレームを1枚（符号化の大きさのまま）JPEGにするffmpegの引数を作る
 *
 * @param output 出力のJPEGのパス
 * @returns ffmpegの引数
 */
export function firstKeyframeJpegArgs(output: string): string[] {
  return [
    '-v',
    'error',
    '-y',
    '-skip_frame',
    'nokey',
    '-i',
    'pipe:0',
    '-map',
    '0:v:0',
    '-frames:v',
    '1',
    '-q:v',
    '2',
    output,
  ];
}

/**
 * 標準入力の録画から、矩形とその1画素外側だけを生の画素（yuv444p）で標準出力へ。既定はIフレームのみ、
 * allFramesなら全フレーム（Iフレームで読み取れなかったときの読み直し。docs/design/cm-detection.md §4.3の1）
 *
 * @param rect 矩形（符号化の画素）
 * @param options `allFrames`をtrueにすると全フレームを読む
 * @returns ffmpegの引数
 */
export function rawCropArgs(rect: LogoRect, options: { allFrames?: boolean } = {}): string[] {
  return [
    '-v',
    'error',
    ...(options.allFrames === true ? [] : ['-skip_frame', 'nokey']),
    '-i',
    'pipe:0',
    '-map',
    '0:v:0',
    '-an',
    '-sn',
    '-dn',
    '-vf',
    `format=yuv444p,crop=${rect.w + 2}:${rect.h + 2}:${rect.x - 1}:${rect.y - 1}:exact=1`,
    // 生の画素の出力は既定で一定のフレームレートに揃え、飛ばしたフレームを複製してしまうので、そのまま出す
    '-fps_mode',
    'passthrough',
    '-f',
    'rawvideo',
    '-pix_fmt',
    'yuv444p',
    'pipe:1',
  ];
}

/**
 * 生の画素（yuv444p）のファイルを、近い画素のまま拡大してPNGにするffmpegの引数を作る
 *
 * @param input 生の画素のファイル（`raw`）、その大きさ（`width`・`height`）、拡大後の大きさ（`outWidth`・`outHeight`）、出力のPNG（`output`）
 * @returns ffmpegの引数
 */
export function rawToPngArgs(input: {
  raw: string;
  width: number;
  height: number;
  outWidth: number;
  outHeight: number;
  output: string;
}): string[] {
  return [
    '-v',
    'error',
    '-y',
    '-f',
    'rawvideo',
    '-pix_fmt',
    'yuv444p',
    '-s',
    `${input.width}x${input.height}`,
    '-i',
    input.raw,
    '-vf',
    `scale=${input.outWidth}:${input.outHeight}:flags=neighbor`,
    '-frames:v',
    '1',
    input.output,
  ];
}

/** 確かめのサムネイルの横幅（ピクセル） */
export const CHECK_THUMB_WIDTH = 320;

/**
 * 取り出した録画のsec秒目の1枚を、表示の比率に直して縮めるffmpegの引数を作る
 *
 * @param input 入力の録画ファイル
 * @param sec 取る位置（秒）。負の値は0にする
 * @param output 出力のJPEGのパス
 * @returns ffmpegの引数
 */
export function thumbAtArgs(input: string, sec: number, output: string): string[] {
  return [
    '-v',
    'error',
    '-y',
    '-ss',
    Math.max(0, sec).toFixed(3),
    '-i',
    input,
    '-map',
    '0:v:0',
    '-vf',
    `scale=${CHECK_THUMB_WIDTH}:trunc(${CHECK_THUMB_WIDTH}/dar/2)*2,setsar=1`,
    '-frames:v',
    '1',
    '-q:v',
    '4',
    output,
  ];
}

/**
 * JPEGの大きさを、SOFの見出しから読む
 *
 * @param bytes JPEGのバイト列
 * @returns 幅と高さ（ピクセル）。読めなければnull
 */
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let at = 2;
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) {
      at += 1;
      continue;
    }
    const marker = bytes[at + 1] ?? 0;
    // パディングの0xFFと、長さを持たないマーカー
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    const length = ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0);
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      const height = ((bytes[at + 5] ?? 0) << 8) | (bytes[at + 6] ?? 0);
      const width = ((bytes[at + 7] ?? 0) << 8) | (bytes[at + 8] ?? 0);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (length < 2) return null;
    at += 2 + length;
  }
  return null;
}
