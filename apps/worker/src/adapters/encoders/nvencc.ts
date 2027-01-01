/**
 * NVEncC（NVIDIA）のエンコーダー。
 *
 * 呼び出す外部コマンドはNVEncC。起動は呼び出し側（tsreplaceのアダプタ）が行う。
 *
 * @see docs/design/encoders.md §2.2
 * @module
 */
import { type RigayaDialect, decoderFor, rigayaArgs } from './rigaya';
import type { EncodeArgsContext, VideoEncoder } from './types';

export { decoderFor };

const NVENC_DIALECT: RigayaDialect = {
  backend: [],
  passFps: true,
  avhwArgs: [],
  deinterlace: (mode) => [
    // 放送の映像は上のフィールドが先
    '--tff',
    ...(mode === 'bob' ? ['--vpp-deinterlace', 'bob'] : ['--vpp-bwdif', 'mode=bob,order=tff']),
  ],
  quality: (qvbr) => ['--qvbr', String(qvbr)],
  extraArgs: true,
};

/**
 * NVEncCの引数を作る（共通の組み立ては`rigayaArgs`）
 *
 * @param context 入力
 * @returns NVEncCの引数
 */
export function nvenccArgs(context: EncodeArgsContext): string[] {
  return rigayaArgs(context, NVENC_DIALECT);
}

/**
 * NVEncCのエンコーダーを作る。
 *
 * @param command NVEncCの実行ファイル
 * @returns エンコーダー
 */
export function createNvencEncoder(command: string): VideoEncoder {
  return { id: 'nvenc', command, args: nvenccArgs };
}
