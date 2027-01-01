/**
 * QSVEncC（Intel）のエンコーダー。
 *
 * 呼び出す外部コマンドはQSVEncC。起動は呼び出し側（tsreplaceのアダプタ）が行う。
 *
 * @see docs/design/encoders.md §2.2
 * @module
 */
import { type RigayaDialect, rigayaArgs } from './rigaya';
import type { EncodeArgsContext, VideoEncoder } from './types';

/**
 * 画質の値（プロファイルのqvbr。NVENCの尺度）からICQの値への差分。値は1つのまま持ち、エンコーダーごとに差分を足す
 * （docs/design/encoders.md §12の6）。qvbr 36（標準）でICQ 26、32（高画質）で22、40（長時間）で30。
 * shortcut: 実機で未確認、同じ番組でNVENCのqvbr 36とビットレートがそろうICQの値を測って差分を決め直す
 */
export const QSV_ICQ_OFFSET = -10;

/**
 * プロファイルのqvbrから、ICQの値を求める。
 *
 * @param qvbr 画質の値（プロファイルのqvbr。NVENCの尺度）
 * @returns ICQの値（1〜51）
 */
export const qsvIcq = (qvbr: number): number =>
  Math.min(51, Math.max(1, Math.round(qvbr + QSV_ICQ_OFFSET)));

const QSV_DIALECT: RigayaDialect = {
  // 既定のautoはQSVがだめなときVA-APIに落ちる。落ちたことに気づけるよう、QSVと明記する
  backend: ['--backend', 'qsv'],
  // shortcut: 実機で未確認、--fpsは--rawのときのみ有効という説明のとおり渡さない。mpegtsでも効くと分かれば渡す
  passFps: false,
  avhwArgs: [],
  deinterlace: () => [
    '--tff',
    // shortcut: 実機で未確認、bwdifはOpenCL（intel-opencl-icd）が要る見込みなので、設定がbwdifでも、
    // OpenCLなしで動くGPUのbobにする。OpenCLで動くと分かればbwdif（mode=bob,order=tff）に戻す
    '--vpp-deinterlace',
    'bob',
  ],
  // shortcut: 実機で未確認、ICQ（VA-APIに落ちたときはCQP）。通らなければ--cqpか--qvbrに替える
  quality: (qvbr) => ['--icq', String(qsvIcq(qvbr))],
  extraArgs: false,
};

/**
 * QSVEncCの引数を作る（共通の組み立ては`rigayaArgs`）
 *
 * @param context 入力
 * @returns QSVEncCの引数
 */
export function qsvenccArgs(context: EncodeArgsContext): string[] {
  return rigayaArgs(context, QSV_DIALECT);
}

/**
 * QSVEncCのエンコーダーを作る。
 *
 * @param command QSVEncCの実行ファイル
 * @returns エンコーダー
 */
export function createQsvEncoder(command: string): VideoEncoder {
  return { id: 'qsv', command, args: qsvenccArgs };
}
