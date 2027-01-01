/**
 * rigayaの3つのエンコーダー（NVEncC、QSVEncC、VCEEncC）に共通の引数の組み立て。
 *
 * 呼び出す外部コマンドはNVEncC、QSVEncC、VCEEncC。起動は呼び出し側（tsreplaceのアダプタ）が行う。
 *
 * @see docs/design/encoders.md §2.2
 * @module
 */
import type { EncodeArgsContext, NvencDecoder } from './types';

/** GOPの長さ（フレーム数）。59.94fpsで約1.5秒（NVEncCの実測の設定。QSVEncC・VCEEncCも同じにする） */
export const GOP_LEN = 90;

/**
 * 入力のデコーダー。autoはHWデコーダー（avhw）。
 * 乱れのない箇所ではavhwとavsw（CPU、libavcodec）の画質が同じで、フィールド順と時刻も正しく、CPU負荷が低い。
 * avswは録画の受信エラー（TEI）の塊で読み取りが致命エラーになる（avsw: failed to send packet to video decoder）。
 * avhwが読めない録画のときだけ、次の試行でavswに切り替える（jobs/convert.ts）。
 * bobはHWの機能なのでavhwが要る（jobs/convert.tsはbobのときavswへ切り替えない）
 *
 * @param decoder 設定のデコーダー
 * @returns 実際に使うデコーダー
 */
export function decoderFor(decoder: NvencDecoder): 'avhw' | 'avsw' {
  return decoder === 'auto' ? 'avhw' : decoder;
}

/**
 * rigayaの3つのエンコーダー（NVEncC、QSVEncC、VCEEncC）の引数の違い。並びと共通の引数は`rigayaArgs`が持ち、
 * ここにはエンコーダーごとに変わる所だけを置く（docs/design/encoders.md §2.2）
 */
export interface RigayaDialect {
  /** 入力の読み方の指定の前に付ける引数（`--backend`など）。NVEncCは何も付けない */
  backend: string[];
  /** 元のフレームレートを`--fps`で渡すか。QSVEncC・VCEEncCの`--fps`は`--raw`のときのみ有効なので渡さない */
  passFps: boolean;
  /** HWデコーダー（avhw）を明記する引数。NVEncCとQSVEncCは既定がavhwなので何も付けない */
  avhwArgs: string[];
  /** フィールド順の指定とインターレース解除。modeはプロファイルの値 */
  deinterlace: (mode: 'bwdif' | 'bob') => string[];
  /** 画質の引数。値はプロファイルのqvbr（NVENCの尺度）で、エンコーダーごとの差分を足して渡す */
  quality: (qvbr: number) => string[];
  /** プロファイルのextraArgsを渡すか。NVEncCの生の引数なので、NVEncCのときのみ */
  extraArgs: boolean;
}

/**
 * "30000/1001"の形で、分子と分母が正の値だけを通す
 *
 * @param rate フレームレートの文字列
 * @returns 通ったフレームレート。形が違う、またはnull・undefinedならnull
 */
function validFrameRate(rate: string | null | undefined): string | null {
  const match = /^(\d+)\/(\d+)$/.exec(rate ?? '');
  if (match === null) return null;
  return Number(match[1]) > 0 && Number(match[2]) > 0 ? `${match[1]}/${match[2]}` : null;
}

/**
 * NVEncC・QSVEncC・VCEEncCに共通の引数。
 * 固定の部分：`--avsync forcecfr`（乱れの後のタイムスタンプ逆転で止まらないために必須）、
 * `--output-format mpegts`、HEVC、Bフレームなし、GOP 90。
 * avhwはNVEncC・QSVEncCの既定なので何も付けず、avswのときだけ`--avsw`を付ける（実測のコマンドと同じ形）。
 * fps_modeのfilm24・vfrは未検証なので、cfr60と同じ引数で変換する（呼び出し側がmetricsに残す）。
 *
 * @param context 入力
 * @param dialect エンコーダーごとの引数の違い
 * @returns エンコーダーの引数
 */
export function rigayaArgs(context: EncodeArgsContext, dialect: RigayaDialect): string[] {
  const { profile, quality, input, output } = context;
  const tier = profile.qualityParams[quality];
  const decoder = decoderFor(context.decoder);

  const args = ['-i', input, '--input-format', 'mpegts', ...dialect.backend];
  // 頭に抜けのある録画ではNVEncCの見積もりが外れ（例23.976fps）、forcecfrでその2倍に間引いてしまう。
  // 元の映像に書かれたフレームレートを渡して見積もらせない
  const inputFrameRate = validFrameRate(context.inputFrameRate);
  if (dialect.passFps && inputFrameRate !== null) args.push('--fps', inputFrameRate);
  if (decoder === 'avsw') args.push('--avsw');
  else args.push(...dialect.avhwArgs);
  if (profile.deinterlace !== 'none') args.push(...dialect.deinterlace(profile.deinterlace));
  args.push('--avsync', 'forcecfr');
  args.push(
    '-c',
    'hevc',
    ...dialect.quality(tier.qvbr),
    '--gop-len',
    String(GOP_LEN),
    '--bframes',
    '0',
  );
  if (tier.scale !== undefined)
    args.push('--output-res', `${tier.scale.width}x${tier.scale.height}`);
  if (dialect.extraArgs) args.push(...profile.extraArgs);
  args.push('--output-format', 'mpegts', '-o', output);
  return args;
}
