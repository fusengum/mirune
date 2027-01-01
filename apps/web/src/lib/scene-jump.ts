/**
 * 再生画面の「字幕から探す」のカードから、プレーヤーへ「この秒へ移る」と伝える。
 *
 * カードとプレーヤーはページの別の枝にあるので、windowのイベントで渡す（ページは読み直さない）。
 *
 * @see docs/design/caption-search.md §6.3
 * @module
 */

/** 「この秒へ移る」を伝えるwindowのイベントの名前。`detail`は移り先の秒 */
export const SCENE_JUMP_EVENT = 'mirune:scene-jump';

/**
 * プレーヤーに、指定した秒へ移るよう伝える。
 *
 * @param sec - 移り先の秒
 */
export function requestSceneJump(sec: number): void {
  window.dispatchEvent(new CustomEvent<number>(SCENE_JUMP_EVENT, { detail: sec }));
}

/** 再生は、字幕の時刻のこの秒数だけ手前から始める（話し始めに合わせて出るので、言葉の頭を聞けるように） */
export const SCENE_LEAD_SEC = 3;

/**
 * 再生を始める秒を求める（字幕の時刻の3秒手前。0より小さければ0。整数）。
 *
 * @param lineSec - 字幕の時刻（秒）
 * @returns 再生を始める秒
 */
export const sceneStartSec = (lineSec: number): number =>
  Math.max(0, Math.floor(lineSec) - SCENE_LEAD_SEC);
