/**
 * 変換の端・生放送の端に追いついたときの扱い（副作用なし）。
 *
 * 再生用のプレイリストは作りながら伸びる（ENDLISTなし）。再生が伸びに追いつくと、ブラウザは止まる。
 *  - 純粋なバッファ切れ：「読み込み中です。」を出し、先が貯まってから続ける（がたつきを避ける）
 *  - Safariのそのままの再生は、伸びている途中のプレイリストの端で`ended`を出す。見終わったのではなく、
 *    追いついただけなので、見分けて待ち、伸びたらプレイリストを読み直して続ける
 *  - Safariのそのままの再生は、倍速のまま端に着くと止まる。録画中の番組の端の近くでは等速に落とす
 *
 * @see docs/design/playback.md §13
 * @module
 */
import { isNearEnd } from './player-end';
import { type Availability, isComplete } from './player-seek';

/** 端で止まったとき、続けるまでに貯めておく先の長さ（秒） */
export const CATCHUP_AHEAD_SEC = 6;
/** 端で止まったとみなす、位置から見られる範囲の先までの長さ（秒）。これより先があれば、ただの読み込み待ち */
export const EDGE_NEAR_SEC = 2;
/** 一時停止でないのに位置が進まなければ、止まっているとみなす時間（ミリ秒） */
export const STUCK_MS = 1000;
/** 追いつきを待っていて、見られる範囲がこの時間伸びなければ、待つのをやめる（ミリ秒） */
export const CATCHUP_GIVE_UP_MS = 20_000;
/** 位置が進んだとみなす最小の変化（秒） */
export const MOVED_EPSILON_SEC = 0.05;
/** 録画中の番組で、先がこれより短くなったら等速に落とす（秒。Safariのそのままの再生のみ） */
export const SLOWDOWN_ENTER_SEC = 10;
/** 等速に落としたあと、先がこれ以上になったら選んだ速さに戻す（秒）。入る長さより大きくして、行き来を防ぐ */
export const SLOWDOWN_LEAVE_SEC = 20;

/**
 * 始め直す・移動したあと、続けて再生するか。
 *  - 利用者が止めていた（`userPaused`）：止めたままにする
 *  - 移動の保留中：保留に入るときにプレーヤーが自分で止めたので、入る前に再生していたか（`resumeAfterPending`）で決める
 *  - 追いつきを待って止めている間や、再生中：続ける
 *
 * `userPaused`は、一時停止で、かつ保留中でも追いつきの待ちでもない（プレーヤーが止めたのではない）とき
 *
 * @param input 利用者が止めているか、移動の保留中か、保留に入る前に再生していたか
 * @returns 続けて再生するときはtrue
 */
export function decideAutoplay(input: {
  userPaused: boolean;
  pending: boolean;
  resumeAfterPending: boolean;
}): boolean {
  if (input.userPaused) return false;
  if (input.pending) return input.resumeAfterPending;
  return true;
}

/**
 * 利用者が止めているか。保留中と追いつきの待ちの一時停止は、プレーヤーが自分で止めたもの
 *
 * @param input 一時停止か、移動の保留中か、追いつきを待っているか
 * @returns 利用者が止めているときはtrue
 */
export const isUserPaused = (input: {
  paused: boolean;
  pending: boolean;
  waiting: boolean;
}): boolean => input.paused && !input.pending && !input.waiting;

/** 等速に落としたことを知らせる表示を出しておく長さ（ミリ秒） */
export const THROTTLE_CHIP_MS = 4000;

/** `ended`の見分け結果 */
export type EndedKind =
  /** 本当に最後まで再生した */
  | 'finished'
  /** 伸びている途中のプレイリストの端に追いついただけ */
  | 'caught-up';

/**
 * `ended`が、最後まで再生したのか、端に追いついただけなのかを見分ける。
 * 番組の終わりの近く、またはプレイリストが閉じている（できあがっている）なら、最後まで再生した。
 * そうでなければ、追いついただけ（録画中かどうかは問わない）。
 *
 * @param input 再生位置（秒）、見られる範囲、録画中の番組か
 * @returns 最後まで再生したときは`finished`、追いついただけのときは`caught-up`
 */
export function classifyEnded(input: {
  positionSec: number;
  availability: Availability;
  recording: boolean;
}): EndedKind {
  if (isNearEnd(input.positionSec, input.availability.totalSec, input.recording)) return 'finished';
  if (isComplete(input.availability)) return 'finished';
  return 'caught-up';
}

/**
 * 位置が、見られる範囲の先の近くか（その手前でなければ、ただの読み込み待ち）
 *
 * @param positionSec 再生位置（秒）
 * @param availability 見られる範囲
 * @returns 端の近くのときはtrue
 */
export function isAtEdge(positionSec: number, availability: Availability): boolean {
  if (isComplete(availability)) return false;
  return availability.availableSec - positionSec <= EDGE_NEAR_SEC;
}

/**
 * 追いつきを待っているとき、続けてよいか。できあがっていれば待たず、そうでなければ先が貯まるまで
 *
 * @param positionSec 再生位置（秒）
 * @param availability 見られる範囲
 * @returns 続けてよいときはtrue
 */
export function catchupReady(positionSec: number, availability: Availability): boolean {
  return isComplete(availability) || availability.availableSec - positionSec >= CATCHUP_AHEAD_SEC;
}

/**
 * 見られる範囲が長く伸びていないか（待ち続けない。`ended`なら見終わったものとして扱う）
 *
 * @param lastGrowthAt 見られる範囲が最後に伸びた時刻（ミリ秒）
 * @param now いまの時刻（ミリ秒）
 * @returns 待つのをやめるときはtrue
 */
export const catchupGaveUp = (lastGrowthAt: number, now: number): boolean =>
  now - lastGrowthAt >= CATCHUP_GIVE_UP_MS;

/** 追いつきの待ちをやめたとき、利用者に出すエラーの案内（ですます調。「もう一度再生する」で止まった位置から続ける） */
export const CATCHUP_GAVE_UP_MESSAGE = '再生が途中で停止しました。もう一度お試しください。';

/**
 * 追いつきの待ちをやめたあとの扱い。
 *  - 端での止まり（stall）：再生を続ける
 *  - `ended`の待ち：番組の終わりの近くなら見終わったものとして扱う。そうでなければ、見終わったことにせず
 *    （続きの位置が消えてしまう）、いまの位置を保存してエラーにする
 *
 * @param input `ended`の待ちか端での止まりか、番組の終わりの近くか
 * @returns 続ける（`resume`）、見終わったものとして扱う（`finish`）、エラーにする（`fail`）
 */
export function decideGiveUp(input: {
  kind: 'ended' | 'stall';
  nearEnd: boolean;
}): 'resume' | 'finish' | 'fail' {
  if (input.kind === 'stall') return 'resume';
  return input.nearEnd ? 'finish' : 'fail';
}

/**
 * 等速に落とす判定に使う「先までの長さ」（秒）。録画中の番組は、生放送の端までの長さ（`readableSec`と位置の差）で見る。
 * 見られる範囲（変換ができた分）で見ると、生放送から離れた位置から始めた直後も、変換の先が短いために等速へ落ちてしまう。
 * 変換の端での止まりは、端で待つ仕組み（先を貯めてから続ける）に任せる。生放送の端が分からないとき・録画中でないときは、
 * 見られる範囲の先までで見る
 *
 * @param input 録画中の番組か、生放送の端（秒。分からなければnull）、再生位置、見られる範囲の先（秒）
 * @returns 先までの長さ（秒）
 */
export function throttleAheadSec(input: {
  recording: boolean;
  readableSec: number | null;
  positionSec: number;
  availableSec: number;
}): number {
  const edgeSec =
    input.recording && input.readableSec !== null ? input.readableSec : input.availableSec;
  return edgeSec - input.positionSec;
}

/** 位置の動きの記録。止まっているかを見るため */
export interface MotionMemory {
  positionSec: number;
  /** この位置になった時刻（ミリ秒） */
  at: number;
}

/**
 * 位置の動きの記録を更新する。動いていなければ、前の記録のまま
 *
 * @param previous 前の記録（なければnull）
 * @param positionSec いまの再生位置（秒）
 * @param now いまの時刻（ミリ秒）
 * @returns 新しい記録
 */
export function trackMotion(
  previous: MotionMemory | null,
  positionSec: number,
  now: number,
): MotionMemory {
  if (previous === null || Math.abs(positionSec - previous.positionSec) > MOVED_EPSILON_SEC) {
    return { positionSec, at: now };
  }
  return previous;
}

/** 始め・移動のあと、再生がこの長さ進むまでは、端での待ちに入らない（秒） */
export const PLAYED_MIN_SEC = 1;
/** 見回しの1回で、再生で進んだとみなす位置の変化の上限（秒）。これより大きい変化は、移動やブラウザの位置合わせ */
export const PLAYED_STEP_MAX_SEC = 1.5;

/**
 * 始め・移動のあとに、再生で進んだ長さを数える（秒）。位置そのもの（`currentTime`が1秒以上か）で見ると、続きの
 * 位置合わせ（1秒ほど先へ）や、Safariが伸びている途中のプレイリストを端の近くから始めたときに、まだ1度も再生して
 * いないのに「再生して進んだ」ことになり、始まりの読み込みの途中で止めてしまう。前の位置からの小さな進みだけを足す
 *
 * @param playedSec ここまでに数えた、再生で進んだ長さ（秒）
 * @param previous 前の位置の記録（なければnull）
 * @param positionSec いまの再生位置（秒）
 * @returns 更新した、再生で進んだ長さ（秒）
 */
export function trackPlayed(
  playedSec: number,
  previous: MotionMemory | null,
  positionSec: number,
): number {
  if (previous === null) return playedSec;
  const delta = positionSec - previous.positionSec;
  // 記録を更新する幅（MOVED_EPSILON_SEC）以下の揺れは足さない（前の記録が替わらないので、同じ分を何度も足してしまう）
  return delta > MOVED_EPSILON_SEC && delta <= PLAYED_STEP_MAX_SEC ? playedSec + delta : playedSec;
}

/**
 * 位置の動きを見るべき状態か（移動の保留中・移動中・止めている間・追いつきを待っている間は見ない）
 *
 * @param input 移動の保留中か、移動中か、一時停止か、追いつきを待っているか
 * @returns 位置の動きを見るべきときはtrue
 */
export function isMoving(input: {
  pending: boolean;
  seeking: boolean;
  paused: boolean;
  waiting: boolean;
}): boolean {
  return !input.pending && !input.seeking && !input.paused && !input.waiting;
}

/**
 * 端での止まりとして、追いつきの待ちに入るか。再生が進んでから（`playedSec`がPLAYED_MIN_SEC以上）、端の近くで
 * 先が足りない（読み込みが足りない、または位置が進まない）ときだけ。始めや移動の直後の読み込みは待たない。
 * 位置が1秒以上かでは見ない：続きの位置合わせや、Safariが端の近くから始めたときに、始まりの読み込みの途中で止めてしまう
 *
 * @param input 再生の状態、再生で進んだ長さ、再生位置、見られる範囲
 * @returns 追いつきの待ちに入るときはtrue
 */
export function shouldEnterCatchup(input: {
  pending: boolean;
  paused: boolean;
  seeking: boolean;
  ended: boolean;
  playedSec: number;
  /** 先のデータが足りないか（readyStateがHAVE_FUTURE_DATA未満） */
  starved: boolean;
  stuck: boolean;
  positionSec: number;
  availability: Availability;
}): boolean {
  return (
    !input.pending &&
    !input.paused &&
    !input.seeking &&
    !input.ended &&
    input.playedSec >= PLAYED_MIN_SEC &&
    (input.starved || input.stuck) &&
    isAtEdge(input.positionSec, input.availability)
  );
}

/**
 * 再生しているはずなのに、位置がしばらく進んでいないか（「読み込み中です。」を出す判定に足す）
 *
 * @param memory 位置の動きの記録（なければnull）
 * @param now いまの時刻（ミリ秒）
 * @param playing 再生しているはずか
 * @returns 止まっているとみなすときはtrue
 */
export function isStuck(memory: MotionMemory | null, now: number, playing: boolean): boolean {
  return playing && memory !== null && now - memory.at >= STUCK_MS;
}

/**
 * 等速に落とすか（Safariのそのままの再生で、倍速のとき）。
 *  - 落とす：録画中の番組で、見られる範囲の先までがSLOWDOWN_ENTER_SEC未満
 *  - 戻す：すでに落としているときは、先までがSLOWDOWN_LEAVE_SEC以上になったら（入る長さより大きくして行き来を防ぐ）。
 *    追いつきのあとの再開は、録画中でなくても落としたところから始め、離れたら戻す
 *
 * @param input Safariのそのままの再生か、録画中の番組か、選んだ速さ、先までの長さ（秒）、すでに落としているか
 * @returns 等速に落とすときはtrue
 */
export function decideThrottle(input: {
  native: boolean;
  recording: boolean;
  speed: number;
  aheadSec: number;
  throttled: boolean;
}): boolean {
  if (!input.native || input.speed <= 1) return false;
  if (input.throttled) return input.aheadSec < SLOWDOWN_LEAVE_SEC;
  return input.recording && input.aheadSec < SLOWDOWN_ENTER_SEC;
}

/**
 * 映像に入れる速さ
 *
 * @param speed 利用者が選んだ速さ
 * @param throttled 等速に落としているか
 * @returns 映像に入れる速さ（落としているときは1）
 */
export const effectiveRate = (speed: number, throttled: boolean): number => (throttled ? 1 : speed);

/** 等速に落としているときの案内（利用者向け。ですます調） */
export const THROTTLE_NOTICE = '生放送に近いため、等速で再生しています。';
