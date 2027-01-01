/**
 * tsreplaceとエンコーダーの呼び出しの組み立て（コマンドと引数。実行はしない）。
 *
 * 呼び出す外部コマンド：tsreplace、エンコーダー（NVEncC、ffmpegなど。{@link VideoEncoder}が決める）。
 *
 * @see docs/design/encoders.md
 * @module
 */
import type { VideoEncoder, EncodeArgsContext } from './encoders/types';

/** 外部コマンドの呼び出し */
export interface Invocation {
  /** 実行するコマンド（パス） */
  command: string;
  /** コマンドの引数 */
  args: string[];
}

/** 変換の方式。一括は1回の呼び出し、2段階はエンコーダーとtsreplaceを続けて呼ぶ */
export type ConvertMode = 'batch' | 'two-stage';

type EncodeContext = Omit<EncodeArgsContext, 'input' | 'output'>;

/**
 * 一括：tsreplaceが元のTSを読み、映像だけをエンコーダーの標準入力へ渡し、
 * エンコーダーの出力（標準出力）を映像として元に戻して書く。`-e`以降は丸ごとエンコーダーの引数になる。
 *
 * @param tsreplace tsreplaceのコマンド（パス）
 * @param encoder 映像を変換するエンコーダー
 * @param context エンコーダーの引数を決める設定（入出力を除く）
 * @param input 元のTSのパス
 * @param output 変換後のTSのパス
 * @returns tsreplaceの呼び出し
 */
export function batchInvocation(
  tsreplace: string,
  encoder: VideoEncoder,
  context: EncodeContext,
  input: string,
  output: string,
): Invocation {
  return {
    command: tsreplace,
    args: [
      '-i',
      input,
      '-o',
      output,
      '-e',
      encoder.command,
      ...encoder.args({ ...context, input: '-', output: '-' }),
    ],
  };
}

/**
 * 2段階：エンコーダーが映像だけのファイルを作り、tsreplaceがそれを元のTSに置き換える（`-r`）
 *
 * @param tsreplace tsreplaceのコマンド（パス）
 * @param encoder 映像を変換するエンコーダー
 * @param context エンコーダーの引数を決める設定（入出力を除く）
 * @param input 元のTSのパス
 * @param videoPath エンコーダーが作る映像だけのファイルのパス
 * @param output 変換後のTSのパス
 * @returns エンコーダーの呼び出し（`encode`）と、置き換えの呼び出し（`replace`）
 */
export function twoStageInvocations(
  tsreplace: string,
  encoder: VideoEncoder,
  context: EncodeContext,
  input: string,
  videoPath: string,
  output: string,
): { encode: Invocation; replace: Invocation } {
  return {
    encode: {
      command: encoder.command,
      args: encoder.args({ ...context, input, output: videoPath }),
    },
    replace: { command: tsreplace, args: ['-i', input, '-r', videoPath, '-o', output] },
  };
}
