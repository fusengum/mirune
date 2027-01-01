/**
 * エンコーダー（NVEncC。ソフトウェアのときはffmpeg）の標準エラーに出る進み具合の行を読む。
 *
 * 呼び出し側（変換のジョブ）は、読んだ結果を一定の間隔で記録する。エンコーダーの出力の形はここに閉じ込め、
 * 割合と残り時間だけを外へ渡す。外部コマンドは呼び出さない。
 *
 * NVEncCの行の形（入力の長さが分かるとき）：
 *   `[12.3%] 5000 frames: 580.95 fps, 2451 kb/s, remain 0:01:23, GPU 20%, VE 40%, VD 5%`
 * tsreplaceの一括の方式のように、標準入力から読むと長さが分からず、割合と残りの時間が付かない：
 *   `5000 frames: 580.95 fps, 2451 kb/s, GPU 20%, VE 40%, VD 5%`
 *
 * @module
 */

/** 進み具合の行から読んだ値 */
export interface EncoderProgressLine {
  /** 行に付いている割合（0〜100）。入力の長さが分からないときはnull */
  percent: number | null;
  /** ここまでに変換したフレーム数 */
  frames: number | null;
  /** 変換の速さ（フレーム毎秒）。行になければnull */
  fps: number | null;
  /** 行に付いている残り時間（秒） */
  remainSec: number | null;
}

const PERCENT = /\[(\d+(?:\.\d+)?)%\]/;
const FRAMES = /(\d+)\s+frames:/;
const FPS = /(\d+(?:\.\d+)?)\s+fps/;
// ffmpeg（ソフトウェアの変換）の行：`frame=  409 fps= 57 q=-0.0 size=…`。fps= のあとに空白が入る
// tsreplaceの一括では、行の頭に色の指定（ESC[39m）や別の行の残りが付くので、行頭には固定しない
const FFMPEG_FRAMES = /frame=\s*(\d+)/;
const FFMPEG_FPS = /fps=\s*(\d+(?:\.\d+)?)/;
const REMAIN = /remain\s+(\d+):(\d{2}):(\d{2})/;

/**
 * エンコーダーの標準エラーの1行を読む
 *
 * @param line 標準エラーの1行
 * @returns 読んだ値。進み具合の行でなければnull
 */
export function parseEncoderProgress(line: string): EncoderProgressLine | null {
  const percent = PERCENT.exec(line)?.[1];
  const frames = FRAMES.exec(line)?.[1] ?? FFMPEG_FRAMES.exec(line)?.[1];
  if (percent === undefined && frames === undefined) return null;
  const remain = REMAIN.exec(line);
  // ffmpegの行は'409 fps= 57'で、FPSの形に先頭のフレーム数が当たるので、先にffmpegの形を見る
  const fps = FFMPEG_FPS.exec(line)?.[1] ?? FPS.exec(line)?.[1];
  return {
    percent: percent === undefined ? null : Number(percent),
    frames: frames === undefined ? null : Number(frames),
    fps: fps === undefined ? null : Number(fps),
    remainSec:
      remain === null
        ? null
        : Number(remain[1]) * 3600 + Number(remain[2]) * 60 + Number(remain[3]),
  };
}

/** 進み具合の見積もり */
export interface ProgressEstimate {
  /** 0〜99。100は完了してから（検証と配置が残っている間は99まで） */
  percent: number;
  /** 残りの目安（秒）。求められなければnull */
  etaSec: number | null;
}

/**
 * 変換後に出るフレーム数を見込む。インターレース解除（bob）は1フレームを2つにするので2倍、
 * しなければ元のフレームレートのまま。元の長さが分からなければnull（フレームレートが分からなければ29.97として見込む）
 *
 * @param input 元の長さ（`durationSec`、秒）、元のフレームレート（`sourceFps`）、インターレース解除の方式
 * @returns 見込みのフレーム数。元の長さが分からないときはnull
 */
export function expectedOutputFrames(input: {
  durationSec: number | null;
  sourceFps: number | null;
  deinterlace: 'bwdif' | 'bob' | 'none';
}): number | null {
  const { durationSec, sourceFps, deinterlace } = input;
  if (durationSec === null || durationSec <= 0) return null;
  const base = sourceFps !== null && sourceFps > 0 ? sourceFps : 29.97;
  return durationSec * (deinterlace === 'none' ? base : base * 2);
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/**
 * 行から割合と残りの目安を求める。行に割合があればそれを使い、なければフレーム数を見込みの総数で割る。
 * 見込みがずれても100には届かないよう99で止める（完了は検証のあと）
 *
 * @param line {@link parseEncoderProgress}が読んだ行
 * @param expectedFrames 変換後に出るフレーム数の見込み。分からなければnull
 * @returns 割合と残りの目安。求められなければnull
 */
export function estimateProgress(
  line: EncoderProgressLine,
  expectedFrames: number | null,
): ProgressEstimate | null {
  const rate = line.fps !== null && line.fps > 0 ? line.fps : null;
  if (line.percent !== null) {
    const percent = clamp(line.percent, 0, 99);
    let etaSec = line.remainSec;
    if (etaSec === null && rate !== null && line.frames !== null && line.percent > 0) {
      const total = line.frames / (line.percent / 100);
      etaSec = (total - line.frames) / rate;
    }
    return { percent, etaSec: etaSec === null ? null : Math.max(0, Math.round(etaSec)) };
  }
  if (line.frames === null || expectedFrames === null || expectedFrames <= 0) return null;
  const percent = clamp((line.frames / expectedFrames) * 100, 0, 99);
  const etaSec =
    rate === null ? null : Math.max(0, Math.round((expectedFrames - line.frames) / rate));
  return { percent, etaSec };
}
