/**
 * 音声の文字起こしを新しく始めてよいか、区切りの前に譲るか。副作用なし。
 * 変換と視聴が先：更新のシグナル、視聴のための変換、待っている変換、このマシンで動いている変換、変換を行う時間帯の外
 * のどれかがあれば止める。上の順で最初に当たった理由を返す。
 * GPUのメモリに余裕があれば（gpuRoom）、変換があっても止めない（変換の速さは変わらない）。
 * ただし、上書きの迫った変換（急ぎ）が待っている間は止める。
 *
 * @see docs/design/transcript-search.md §7.3
 * @module
 */
import { isWithinWindow, jstHourOf } from '@mirune/shared/domain';

/** 文字起こしを始めてよいかの判定に使う、Redisの状況とGPUの空き */
export interface TranscribeGateInput {
  /** 判定する時刻 */
  now: Date;
  /** 変換の受け付けを止めるシグナル（mirune:convert:drain） */
  draining: boolean;
  /** このマシンで視聴のために動いているトランスコードの数 */
  transcodes: number;
  /** convert・convert-urgent・convert-ringのwaiting＋prioritizedの合計 */
  convertWaiting: number;
  /** そのうち、急ぎ（convert-urgent）の数 */
  urgentWaiting: number;
  /** このマシンで動いている変換の数 */
  converting: number;
  /** 変換の分を空けても、GPUに載せる余裕があるか（gpu-room.ts）。分からなければfalse */
  gpuRoom: boolean;
  /** 変換を行う時間帯（日本時間の時）。設定がなければ両方null（常時） */
  windowStart: number | null;
  /** 変換を行う時間帯の終わり（日本時間の時）。設定がなければnull */
  windowEnd: number | null;
}

/** 文字起こしを始められない理由。Redisの状況のキー（`blocked`）にもこの文字列を書く。webが利用者の言葉に変換する */
export type TranscribeBlock = 'draining' | 'viewing' | 'convert_waiting' | 'converting' | 'window';

/**
 * 文字起こしを始められない理由を返す。
 *
 * @param input - Redisの状況とGPUの空き
 * @returns 最初に当たった理由。始めてよいならnull
 */
export function transcribeBlock(input: TranscribeGateInput): TranscribeBlock | null {
  if (input.draining) return 'draining';
  if (input.transcodes > 0) return 'viewing';
  if (input.urgentWaiting > 0) return 'convert_waiting';
  if (!input.gpuRoom) {
    if (input.convertWaiting > 0) return 'convert_waiting';
    if (input.converting > 0) return 'converting';
  }
  if (!isWithinWindow(jstHourOf(input.now), input.windowStart, input.windowEnd)) return 'window';
  return null;
}

/** 始められない理由ごとの、利用者に見せる説明 */
export const TRANSCRIBE_BLOCK_LABELS: Record<TranscribeBlock, string> = {
  draining: '更新のため止めている',
  viewing: '視聴のための変換が動いている',
  convert_waiting: '変換が待っている',
  converting: 'このマシンで変換が動いている',
  window: '変換を行う時間帯の外',
};
