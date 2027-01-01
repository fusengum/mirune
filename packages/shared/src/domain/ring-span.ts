/**
 * リングの上書きの見込み。
 *
 * リングはバイトで回るので、記録の頭が上書きされる時刻は「録り始め + ring_days × 24時間」の固定ではない。
 * 上書きは、書き込みの先頭が記録の頭に追いついたときに始まる（mirakcは記録のstartを進めて頭を切り詰める）。
 * 書き込みの速さが一定なら、リングが保持する時間（保持の幅）Sは一定で、録り始めがTの記録の頭は T + S に上書きされる。
 * 実測：保持の幅は、同じring_days=1.0で、ビットレートの低い局が約26.2時間、高い局が約21.75〜22.25時間だった
 * （固定の24時間だと、後者は約2時間早く消える）。
 *
 * 保持の幅は、記録が完全に消えたときの経過から測る：記録の終わりの時刻から、消えたことに気づいた今までが、保持の幅S
 * （終わりのデータが上書きされるのは、終わりの時刻 + S）。突き合わせの間隔（5分）の分だけ長めに出る。
 *
 * @see docs/design/retention.md §8
 * @see docs/design/convert-direct.md §4
 * @module
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

// 測った保持の幅を受け入れる範囲（ring_days × 24時間に対する倍率）。停止の間に消えた記録の長い経過を除く
const ACCEPT_MIN_RATIO = 0.25;
const ACCEPT_MAX_RATIO = 4;

/**
 * 消えた記録（終わりの時刻の一覧）から、保持の幅（ミリ秒）を測る。いちばん新しく終わったもの（経過が最も短い）を使い、
 * 受け入れる範囲の外なら捨てる。
 *
 * @param vanishedEndsMs 消えた記録の終わりの時刻（UNIXミリ秒）
 * @param nowMs 現在時刻（UNIXミリ秒）
 * @param ringDays リングに残す日数
 * @returns 保持の幅（ミリ秒）。測れなければnull
 */
export function observeRingSpanMs(
  vanishedEndsMs: readonly number[],
  nowMs: number,
  ringDays: number,
): number | null {
  const planned = ringDays * DAY_MS;
  const spans = vanishedEndsMs
    .map((end) => nowMs - end)
    .filter((span) => span >= planned * ACCEPT_MIN_RATIO && span <= planned * ACCEPT_MAX_RATIO);
  return spans.length === 0 ? null : Math.min(...spans);
}

/**
 * 記録の頭が上書きされる時刻を見積もる。測った保持の幅があればそれ、なければring_days × 24時間を使う。
 *
 * @param input 見積もりの入力
 * @param input.recordStartMs 記録の録り始めの時刻（UNIXミリ秒）
 * @param input.observedSpanMs 測った保持の幅（ミリ秒）。測れていなければnull
 * @param input.ringDays リングに残す日数
 * @returns 上書きされる時刻（UNIXミリ秒）
 */
export function estimateOverwriteAtMs(input: {
  recordStartMs: number;
  observedSpanMs: number | null;
  ringDays: number;
}): number {
  return input.recordStartMs + (input.observedSpanMs ?? input.ringDays * DAY_MS);
}

/**
 * リングの今の保持の幅から見た、この記録の頭が上書きされる時刻を求める。リングが満ちていて、いちばん古い記録の
 * 録り始めが「今のリングの先頭」のときに正しい。
 *
 * @param input 見積もりの入力
 * @param input.recordStartMs 記録の録り始めの時刻（UNIXミリ秒）
 * @param input.oldestStartMs リング内で最も古い記録の録り始めの時刻（UNIXミリ秒）。分からなければnull
 * @param input.nowMs 現在時刻（UNIXミリ秒）
 * @returns 上書きされる時刻（UNIXミリ秒）。この記録がいちばん古いとき、またはリングの先頭が分からないときはnull
 *   （満ちていないリングで、早すぎる見込みを出さないため）
 */
export function liveOverwriteAtMs(input: {
  recordStartMs: number;
  oldestStartMs: number | null;
  nowMs: number;
}): number | null {
  if (input.oldestStartMs === null || input.oldestStartMs >= input.recordStartMs) return null;
  return input.recordStartMs + (input.nowMs - input.oldestStartMs);
}
