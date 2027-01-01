/**
 * 弾むマーカー（`--motion-pop`）を出すかの判定。
 * 「残す」を押してマーカーが付いたときだけ弾ませたい。ページを開いたときに残してある番組のマーカーや、
 * 自動の更新で現れるマーカーは弾ませない。押した時刻を記録し、その直後に現れたマーカーだけを弾ませる
 *
 * @see docs/design/immersive-mode.md §1
 * @see docs/design/motion.md §5
 * @module
 */

/** 押してから、マーカーが現れるまで待つ上限（サーバーへの依頼と画面の読み直しの時間。ミリ秒） */
export const POP_WINDOW_MS = 4000;

/**
 * 押した時刻から`now`までが、弾ませる範囲か。押していなければ（armedAtがnull）偽
 *
 * @param armedAt 押した時刻（ミリ秒）。押していなければnull
 * @param now いまの時刻（ミリ秒）
 * @returns 弾ませるときはtrue
 */
export function popArmed(armedAt: number | null, now: number): boolean {
  return armedAt !== null && now >= armedAt && now - armedAt <= POP_WINDOW_MS;
}

let armedAt: number | null = null;

/** 「残す」などを押したときに呼ぶ */
export function armPop(): void {
  armedAt = Date.now();
}

/**
 * いま現れたマーカーを弾ませるか（押した直後なら真）
 *
 * @returns 弾ませるときはtrue
 */
export function isPopArmed(): boolean {
  return popArmed(armedAt, Date.now());
}
