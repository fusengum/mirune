/**
 * VCEEncC（AMD）のエンコーダー。
 *
 * 呼び出す外部コマンドはVCEEncC。起動は呼び出し側（tsreplaceのアダプタ）が行う。
 *
 * @see docs/design/encoders.md §2.2
 * @module
 */
import { type RigayaDialect, rigayaArgs } from './rigaya';
import type { EncodeArgsContext, VideoEncoder } from './types';

/**
 * 画質の値（プロファイルのqvbr。NVENCの尺度）からCQPのQPへの差分。qvbr 36（標準）でQP 28、32で24、40で32。
 * shortcut: 実機で未確認、同じ番組でNVENCのqvbr 36とビットレートがそろうQPを測って差分を決め直す
 */
export const VCE_QP_OFFSET = -8;

/**
 * プロファイルのqvbrから、CQPのQPを求める。
 *
 * @param qvbr 画質の値（プロファイルのqvbr。NVENCの尺度）
 * @returns QP（0〜51）
 */
export const vceQp = (qvbr: number): number =>
  Math.min(51, Math.max(0, Math.round(qvbr + VCE_QP_OFFSET)));

const VCE_DIALECT: RigayaDialect = {
  // LinuxはAMFを使わずVA-APIで動かす。--backendを指定しないとAMFの部品（libamfrt64.so.1）を探して失敗する
  // （docs/design/encoders.md §13の実測）。必ず付ける
  backend: ['--backend', 'vaapi'],
  // shortcut: 実機で未確認、--fpsは--rawのときのみ有効という説明のとおり渡さない
  passFps: false,
  // VA-APIでは--avhwを明記したときのみHWで読む（資料）
  avhwArgs: ['--avhw'],
  deinterlace: (mode) => [
    '--interlace',
    'tff',
    // shortcut: 実機で未確認、VCEEncCにはGPU固有のbobがなく、どちらもOpenCL（Mesaのrusticl）のフィルターを使う見込み。
    // OpenCLが動かないマシンではインターレース解除ができず変換が失敗する。そのときはdocs/design/encoders.md §2.5のffmpegの形にする
    ...(mode === 'bob' ? ['--vpp-yadif', 'mode=bob_tff'] : ['--vpp-bwdif', 'mode=bob,order=tff']),
  ],
  // shortcut: 実機で未確認、HEVCでは--qvbrが使えない（資料）ので--cqpにする。通らなければ--vbr 0 --qvbr-qualityを試す
  quality: (qvbr) => {
    const qp = vceQp(qvbr);
    return ['--cqp', `${qp}:${qp + 2}:${qp + 4}`];
  },
  extraArgs: false,
};

/**
 * VCEEncCの引数を作る（共通の組み立ては`rigayaArgs`）
 *
 * @param context 入力
 * @returns VCEEncCの引数
 */
export function vceenccArgs(context: EncodeArgsContext): string[] {
  return rigayaArgs(context, VCE_DIALECT);
}

/**
 * VCEEncCのエンコーダーを作る。
 *
 * @param command VCEEncCの実行ファイル
 * @returns エンコーダー
 */
export function createVceEncoder(command: string): VideoEncoder {
  return { id: 'amf', command, args: vceenccArgs };
}
