/**
 * 番組ごとの検出（cm-detect）を新しく始めてよいか。副作用なし。
 * 変換と視聴を優先する：視聴のための変換が動いている、急ぎの変換（convert-urgent）が待っている、ロゴ作り（cm-logo）が
 * 動いている、変換の受け付けを止めるシグナルがある、のどれかの間は始めない（動いているものは止めない）。
 * 「変換を行う時間帯」の外も始めない。ただしDRの上書きまでCM_DETECT_SOON_MSを切った番組は、時間帯の外でも動かす。
 *
 * @see docs/design/cm-detection.md §4.7
 * @module
 */
import { isWithinWindow, jstHourOf } from '@mirune/shared/domain';

/** 時間帯の外でも動かす、上書きまでの残り（ミリ秒。6時間） */
export const CM_DETECT_SOON_MS = 6 * 3_600_000;

/** 検出を始めてよいかの判定に使う、Redisの状況と設定 */
export interface CmDetectGateInput {
  /** 判定する時刻 */
  now: Date;
  /** 変換の受け付けを止めるシグナル（mirune:convert:drain） */
  draining: boolean;
  /** このマシンで視聴のために動いているトランスコードの数 */
  transcodes: number;
  /** convert-urgentの待ちの数 */
  urgentWaiting: number;
  /** convert（急ぎでない変換）の順番待ちの数（waiting＋prioritized。このMirune全体） */
  convertWaiting: number;
  /** ロゴ作りが動いている（このMirune全体のロックがある） */
  cmLogoBusy: boolean;
  /** 変換を行う時間帯（日本時間の時）。設定がなければ両方null（常時） */
  windowStart: number | null;
  /** 変換を行う時間帯の終わり（日本時間の時）。設定がなければnull */
  windowEnd: number | null;
}

/** 検出を始められない理由 */
export type CmDetectBlock = 'draining' | 'viewing' | 'urgent' | 'cm_logo' | 'window';

/**
 * どの番組にも当てはまる止める理由（時間帯を除く）を返す。
 *
 * @param input - Redisの状況と設定
 * @returns 止める理由。なければnull
 */
export function cmDetectCommonBlock(
  input: CmDetectGateInput,
): Exclude<CmDetectBlock, 'window'> | null {
  if (input.draining) return 'draining';
  if (input.transcodes > 0) return 'viewing';
  if (input.urgentWaiting > 0) return 'urgent';
  if (input.cmLogoBusy) return 'cm_logo';
  return null;
}

/**
 * この番組を始めてよいかを判定する。
 *
 * @param input - Redisの状況と設定
 * @param overwriteAtMs - DRが上書きされる見込みの時刻（エポックミリ秒）。分からなければnull
 * @returns 止める理由。始めてよいならnull
 */
export function cmDetectBlock(
  input: CmDetectGateInput,
  overwriteAtMs: number | null,
): CmDetectBlock | null {
  const common = cmDetectCommonBlock(input);
  if (common !== null) return common;
  if (isWithinWindow(jstHourOf(input.now), input.windowStart, input.windowEnd)) return null;
  const soon = overwriteAtMs !== null && overwriteAtMs - input.now.getTime() < CM_DETECT_SOON_MS;
  return soon ? null : 'window';
}

/**
 * このマシンで、いま同時に調べてよい数。止める理由（時間帯を除く）があれば0。変換の順番待ちがなく、
 * 視聴のための変換が動いていない（止める理由に含む）ときだけ上限まで、ほかのときは1本。
 * 数が減っても、動いているものは止めない（呼ぶ側は、新しく取るのをやめるだけ）。
 *
 * @param input - Redisの状況と設定
 * @param limit - 設定の同時数の上限
 * @returns 同時に調べてよい数
 * @see docs/design/cm-detection.md §4.22
 */
export function cmDetectSlots(input: CmDetectGateInput, limit: number): number {
  if (cmDetectCommonBlock(input) !== null) return 0;
  if (input.convertWaiting > 0) return 1;
  return Math.max(1, Math.floor(limit));
}

/**
 * このマシンが、いま新しい番組を受け付けている数（Redisの`mirune:worker:<名前>:cm-detect`に書く値）。
 * 別のマシンが、録画データを持つこのマシンに任せるか決めるのと、処理の状況の「同時に調べる数」に使う。
 * 止める理由（時間帯を含む。overwriteAtMsを持たない番組として見る）があれば0：時間帯の外のマシンは、上書きの近い
 * 番組のほかは何も取らないので、持ち主として待たせない。なければ{@link cmDetectSlots}（動いている数は引かない：
 * 持ち主が調べ終わるのを待つのが寄せる理由で、調べている間も「受け付けている」とみなす）。
 *
 * @param input - Redisの状況と設定
 * @param limit - 設定の同時数の上限
 * @returns 受け付けている数
 * @see docs/design/cm-detection.md §4.22
 */
export function cmDetectAccepting(input: CmDetectGateInput, limit: number): number {
  if (cmDetectBlock(input, null) !== null) return 0;
  return cmDetectSlots(input, limit);
}

/** 始められない理由ごとの、利用者に見せる説明 */
export const CM_DETECT_BLOCK_LABELS: Record<CmDetectBlock, string> = {
  draining: '更新のため止めている',
  viewing: '視聴のための変換が動いている',
  urgent: '急ぎの変換が待っている',
  cm_logo: 'ロゴ作りが動いている',
  window: '変換を行う時間帯の外',
};
