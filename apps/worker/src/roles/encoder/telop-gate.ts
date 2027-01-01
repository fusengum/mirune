/**
 * テロップの読み取りを新しく始めてよいか、区切りの前に譲るか。副作用なし。
 * 文字起こしの5つの理由に、「文字起こしが待っている・動いている」を足したもの。文字起こしが先なので、いちばん後に見る。
 * 両方をGPUに同時に載せられるなら（bothRoom）、文字起こしを待たない。
 *
 * @see docs/design/transcript-search.md §8.3
 * @module
 */
import {
  TRANSCRIBE_BLOCK_LABELS,
  type TranscribeBlock,
  type TranscribeGateInput,
  transcribeBlock,
} from './transcribe-gate';

/** テロップの読み取りの判定に使う、Redisの状況とGPUの空き */
export interface TelopGateInput extends TranscribeGateInput {
  /** transcribeキューのwaiting＋prioritized＋active＋delayedの合計 */
  transcribing: number;
  /** 文字起こしとOCRを、GPUに同時に載せる余裕があるか（gpu-room.ts） */
  bothRoom: boolean;
}

/** テロップの読み取りを始められない理由。Redisの状況のキー（`blocked`）にもこの文字列を書く */
export type TelopBlock = TranscribeBlock | 'transcribing';

/**
 * テロップの読み取りを始められない理由を返す。
 *
 * @param input - Redisの状況とGPUの空き
 * @returns 始められない理由。始めてよいならnull
 */
export function telopBlock(input: TelopGateInput): TelopBlock | null {
  return (
    transcribeBlock(input) ?? (input.transcribing > 0 && !input.bothRoom ? 'transcribing' : null)
  );
}

/** 始められない理由ごとの、利用者に見せる説明 */
export const TELOP_BLOCK_LABELS: Record<TelopBlock, string> = {
  ...TRANSCRIBE_BLOCK_LABELS,
  transcribing: '音声の文字起こしを先にしている',
};
