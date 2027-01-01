/**
 * 再生の終わりの判定（副作用なし）。
 *
 * 最後まで見たときは、`ended`を受けて「見終わった」として続きの位置を保存し、「最後まで再生しました」の状態にする。
 * ただし終わりの近くでは、最後の断片の復号に失敗して`ended`が来ないまま映像のエラーになることがある
 * （最後の断片が極端に短いなど）。残りが最後の断片1つぶん（END_NEAR_SEC）以内でのエラーは、
 * 見終わったものとして扱い、エラーを出さない。
 *
 * @see docs/design/playback.md §10.5
 * @module
 */

/** 終わりの近く：残りがこの秒数以内（最後の断片は2秒ほど。先読みの余裕を足して5秒） */
export const END_NEAR_SEC = 5;

/**
 * 終わりの近くか。録画中の番組は、全長が終わりではない（読める範囲の先が終わり）のでfalse。
 * 全長を過ぎている位置も「近く」に含める。
 *
 * @param positionSec 再生位置（秒）
 * @param totalSec 番組の全長（秒）
 * @param recording 録画中の番組か
 * @returns 終わりの近くのときはtrue
 */
export function isNearEnd(positionSec: number, totalSec: number, recording: boolean): boolean {
  if (recording || !(totalSec > 0) || !Number.isFinite(positionSec)) return false;
  return totalSec - positionSec <= END_NEAR_SEC;
}

/**
 * 見終わったとして保存する位置（録画の頭からの秒）。全長を送れば、サーバーが「見終わった」と判定する
 * （残りが`finishWindowSec`以内。lib/watch-resume.ts）。
 *
 * @param totalSec 録画の全長（秒）
 * @returns 保存する位置（秒）
 */
export const finishedPositionSec = (totalSec: number): number => Math.max(0, totalSec);

/** 映像の状態（エラーや`emptied`で0に戻った値を、位置として記録しないための入力） */
export interface VideoSnapshot {
  /** 再生位置（秒） */
  currentTime: number;
  /** HTMLMediaElement.readyState。0は何も読み込んでいない（`emptied`のあと） */
  readyState: number;
  /** 映像がエラーになっているか */
  errored: boolean;
}

/**
 * `timeupdate`のたびに「止まる前の位置」を更新してよいか
 *
 * @param video 映像の状態
 * @returns 更新してよいときはtrue
 */
export function shouldTrackPosition(video: VideoSnapshot): boolean {
  return !video.errored && video.readyState > 0 && Number.isFinite(video.currentTime);
}

/** 読み込み済みの終わりから、この秒数以内の位置を「読み込み済みの終わりまで来た」とみなす */
export const BUFFER_END_NEAR_SEC = 0.5;

/**
 * 最後の断片を読み終えて、`ended`もエラーも来ないまま、読み込み済みの終わりの手前で待ちになって止まったか
 * （最後の断片が極端に短いと起きる）。次の3つがそろえば、その録画の終わりとみなす：
 * プレイリストが終わっている（できあがっている）、読み込み済みの終わりが録画の終わりに近い、位置が読み込み済みの終わりの近く。
 * 録画中の番組は終わりではないのでfalse。止まっているか（待ち・位置が進まない）は呼び出し側が見る
 *
 * @param input 再生位置、読み込み済みの終わり、録画の全長、プレイリストが終わっているか、録画中か
 * @returns 録画の終わりで止まっているときはtrue
 */
export function isStalledAtEnd(input: {
  /** 再生位置（秒） */
  positionSec: number;
  /** 読み込み済みの範囲の終わり（録画の秒）。なければnull */
  bufferedEndSec: number | null;
  totalSec: number;
  /** プレイリストが終わっているか（ENDLIST。ネイティブ再生で分からなければ、見られる範囲が全長に届いているか） */
  playlistComplete: boolean;
  recording: boolean;
}): boolean {
  const { bufferedEndSec } = input;
  if (input.recording || !input.playlistComplete || bufferedEndSec === null) return false;
  if (!Number.isFinite(input.positionSec)) return false;
  return (
    isNearEnd(bufferedEndSec, input.totalSec, false) &&
    bufferedEndSec - input.positionSec <= BUFFER_END_NEAR_SEC
  );
}

/**
 * 画面が隠れたときに、サーバーの再生をその場で終えるか。映像が止まっていれば終える（iPhoneはアプリを閉じる・
 * 切り替えるときに映像を止め、pagehideが来ないことがあるので、ここで終えないと放置のタイマー（60秒）まで変換の枠を
 * ふさぐ）。映像が動いたまま（PCでタブを替えて音だけ視聴する、ピクチャーインピクチャー）なら続ける
 *
 * @param input 画面が隠れているか、映像が止まっているか、サーバーの再生が続いているか
 * @returns その場で終えるときはtrue
 */
export function shouldEndWhenHidden(input: {
  hidden: boolean;
  paused: boolean;
  active: boolean;
}): boolean {
  return input.hidden && input.paused && input.active;
}
