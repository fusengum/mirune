/**
 * 映像エンコーダーの共通の型。
 *
 * エンコーダーは引数だけを組み、起動は呼び出し側（tsreplaceのアダプタ）が行う。
 * エンコーダーごとの外部コマンドは`./nvencc`、`./qsvencc`、`./vceencc`、`./software`に書く。
 *
 * @see docs/design/encoders.md §2
 * @module
 */
import type { ProfileSnapshot } from '@mirune/shared/queue';
import type { EncoderId, QualityTier } from '@mirune/shared/domain';

/** 入力のデコーダー。autoは`decoderFor`でavhwになる */
export type NvencDecoder = 'auto' | 'avhw' | 'avsw';

/** エンコーダーの引数を組むための入力 */
export interface EncodeArgsContext {
  /** 変換のプロファイル */
  profile: ProfileSnapshot;
  /** 画質の段階 */
  quality: QualityTier;
  /** 入力。`-`は標準入力（tsreplaceの -eのとき） */
  input: string;
  /** 出力。`-`は標準出力（tsreplaceの -eのとき） */
  output: string;
  /** 入力のデコーダー */
  decoder: NvencDecoder;
  /**
   * 元の映像のフレームレート（"30000/1001"）。分かればNVEncCに渡す。
   * 渡さないとNVEncCは頭の数秒のフレーム数から見積もり、頭に抜けのある録画で見誤る
   */
  inputFrameRate?: string | null;
}

/** 映像をHEVCにするエンコーダー。引数だけを組み、起動は呼び出し側（tsreplaceのアダプタ）が行う */
export interface VideoEncoder {
  /** エンコーダーの種類 */
  id: EncoderId;
  /** エンコーダーの実行ファイル */
  command: string;
  /** エンコーダーの引数を組む */
  args: (context: EncodeArgsContext) => string[];
}
