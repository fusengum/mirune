/**
 * ソフトウェアのエンコーダー（ffmpegのlibx265）。
 *
 * 呼び出す外部コマンドはffmpeg。tsreplaceの`-e ffmpeg`に渡す形で、起動は呼び出し側（tsreplaceのアダプタ）が行う。
 *
 * @see docs/design/encoders.md §2.4
 * @module
 */
import type { EncodeArgsContext, VideoEncoder } from './types';

/** GOPの長さ（フレーム数）。NVEncCと同じ（59.94fpsで約1.5秒） */
const GOP_LEN = 90;

/**
 * 画質の値（プロファイルのqvbr。NVENCの尺度）からlibx265のcrfへの差分。値は1つのまま持ち、エンコーダーごとに差分を足す
 * （docs/design/encoders.md §12の6）。qvbr 36（標準）でcrf 28（x265の既定）に当たる。
 * 暫定：同じ番組でNVENCとビットレートがそろう値を実機で測って決める
 */
export const SOFTWARE_CRF_OFFSET = -8;

/** libx265のpreset。暫定：1日分を処理できる速さと画質の釣り合いを実機で測って決める（encode-capacity.tsの目安は0.8倍速） */
export const SOFTWARE_PRESET = 'veryfast';

/**
 * プロファイルのqvbrから、libx265のcrfを求める。
 *
 * @param qvbr 画質の値（プロファイルのqvbr。NVENCの尺度）
 * @returns crf（0〜51）
 */
export function softwareCrf(qvbr: number): number {
  return Math.min(51, Math.max(0, Math.round(qvbr + SOFTWARE_CRF_OFFSET)));
}

/**
 * ffmpeg（libx265）の引数を作る。tsreplaceの`-e ffmpeg`に渡す形（docs/design/encoders.md §2.4、実測済み）。
 * 入力は標準入力（`-`。一括）かファイル（2段階）、出力は標準出力かファイル。映像だけを出す。
 * 時刻は`-copyts -start_at_zero`で元のまま。インターレース解除は1フィールドを1フレームにして59.94fpsにする。
 * `extraArgs`はNVEncCの生の引数なので渡さない（呼び出し側が記録に残す）。
 * 読み方（decoder）はffmpegが自分で読むので使わない
 *
 * @param context 入力
 * @returns ffmpegの引数
 */
export function softwareArgs(context: EncodeArgsContext): string[] {
  const { profile, quality, input, output } = context;
  const tier = profile.qualityParams[quality];

  const filters: string[] = [];
  // 放送の映像は上のフィールドが先
  if (profile.deinterlace === 'bwdif') filters.push('bwdif=mode=send_field:parity=tff:deint=all');
  else if (profile.deinterlace === 'bob')
    filters.push('yadif=mode=send_field:parity=tff:deint=all');
  if (tier.scale !== undefined) filters.push(`scale=${tier.scale.width}:${tier.scale.height}`);

  const args = ['-hide_banner', '-y'];
  if (input !== '-') args.push('-nostdin');
  args.push('-f', 'mpegts', '-i', input, '-copyts', '-start_at_zero', '-map', '0:v:0');
  if (filters.length > 0) args.push('-vf', filters.join(','));
  args.push(
    '-an',
    '-c:v',
    'libx265',
    '-preset',
    SOFTWARE_PRESET,
    '-crf',
    String(softwareCrf(tier.qvbr)),
    '-g',
    String(GOP_LEN),
    '-bf',
    '0',
    '-x265-params',
    'log-level=error',
    '-f',
    'mpegts',
    output,
  );
  return args;
}

/**
 * ソフトウェアのエンコーダーを作る。
 *
 * @param ffmpeg ffmpegの実行ファイル
 * @returns エンコーダー
 */
export function createSoftwareEncoder(ffmpeg: string): VideoEncoder {
  return { id: 'software', command: ffmpeg, args: softwareArgs };
}
