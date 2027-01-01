/**
 * 自前のシークバーの計算。副作用を持たない。
 *
 * 再生用のファイルは番組の頭から順に作られ、作り終わるまで「見られる範囲」が伸びていく。
 * バーの全長はサーバーが知っている番組の長さ（program_media.duration_ms）で固定し、
 * ブラウザが報告する長さ（video.duration）は使わない。まだできていない位置が選ばれたら
 * 「保留中の移動」として記録し、見られる範囲がそこまで伸びたら移動する。
 *
 * @see docs/design/playback.md §6.1
 * @module
 */

/** 時間の範囲（秒） */
export interface TimeRange {
  /** 範囲の始め */
  start: number;
  /** 範囲の終わり */
  end: number;
}

/**
 * ブラウザのTimeRangesを配列に（テストしやすい形）
 *
 * @param ranges ブラウザのTimeRanges
 * @returns 範囲の配列（空・壊れた範囲は除く）
 */
export function rangesToList(ranges: {
  length: number;
  start(i: number): number;
  end(i: number): number;
}): TimeRange[] {
  const list: TimeRange[] = [];
  for (let i = 0; i < ranges.length; i += 1) {
    const start = ranges.start(i);
    const end = ranges.end(i);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) list.push({ start, end });
  }
  return list;
}

/**
 * 範囲のいちばん先。空なら0。全長を超える分は切る
 *
 * @param ranges 範囲
 * @param totalSec 全長（秒）
 * @returns いちばん先（秒）
 */
export function rangesEnd(ranges: TimeRange[], totalSec: number): number {
  let end = 0;
  for (const range of ranges) if (range.end > end) end = range.end;
  return clamp(end, 0, totalSec);
}

/** この位置の手前に、再生を続けられるだけの余裕があるとみなす長さ（秒） */
export const READY_MARGIN_SEC = 1;
/** 見られる範囲がここまで全長に近づいたら、作り終わったとみなす（秒） */
export const COMPLETE_MARGIN_SEC = 1;

/** 見られる範囲 */
export interface Availability {
  /** 番組の全長（秒）。サーバーの値 */
  totalSec: number;
  /** 見られる範囲の先（秒）。できあがった分 */
  availableSec: number;
  /** 作り終わったと分かっているか（プレイリストが閉じた）。分からなければundefined */
  complete?: boolean | undefined;
}

/**
 * 作り終わったか
 *
 * @param availability 見られる範囲
 * @returns 作り終わったときはtrue
 */
export const isComplete = ({ totalSec, availableSec, complete }: Availability): boolean =>
  complete === true || availableSec >= totalSec - COMPLETE_MARGIN_SEC;

/**
 * 移動先として受け付ける範囲に収める（0以上、全長の少し手前まで）
 *
 * @param targetSec 移動先（秒）
 * @param totalSec 全長（秒）
 * @returns 収めた移動先（秒）。数でないときは0
 */
export function clampTarget(targetSec: number, totalSec: number): number {
  if (!Number.isFinite(targetSec)) return 0;
  return clamp(targetSec, 0, Math.max(0, totalSec - READY_MARGIN_SEC));
}

/** 移動の判定。いま移動する、できるまで待つ */
export type SeekDecision =
  /** いま移動できる */
  | { kind: 'now'; to: number }
  /** まだできていない。できるまで待つ */
  | { kind: 'pending'; to: number };

/**
 * 移動の判定。作り終わっていれば、見られる範囲の中へ収めて移動する。
 * まだ作っている途中なら、目的の位置の手前に余裕があるときだけ移動し、なければ保留にする。
 *
 * @param targetSec 移動先（秒）
 * @param availability 見られる範囲
 * @returns 移動の判定
 */
export function decideSeek(targetSec: number, availability: Availability): SeekDecision {
  const to = clampTarget(targetSec, availability.totalSec);
  if (isComplete(availability)) {
    return {
      kind: 'now',
      to: Math.min(to, Math.max(0, availability.availableSec - READY_MARGIN_SEC)),
    };
  }
  if (to + READY_MARGIN_SEC <= availability.availableSec) return { kind: 'now', to };
  return { kind: 'pending', to };
}

/** セッションが映像を作れる範囲（記録の頭からの秒） */
export interface SessionWindow {
  /** セッションの映像の0秒が、記録の頭から何秒の位置か。この手前は、このセッションでは見られない */
  originSec: number;
  /** 元の記録から読める範囲の先。録画中の番組では伸びていく。終わった記録・変換済みはnull（全長） */
  readableSec: number | null;
}

/** いまの範囲の先から、これ以上離れた位置は、待つよりセッションを作り直した方が速い（秒） */
export const JUMP_AHEAD_SEC = 30;
/** 録画中の番組で、読める範囲の先からこの秒数の内側は、作り直しても先が足りない */
export const READABLE_EDGE_SEC = 5;

/** セッションを使った移動の判定。{@link SeekDecision}か、始め直し */
export type SessionSeekDecision = (
  | SeekDecision
  /** 位置を指定して、新しいセッションで始め直す（途中からの変換。解像度の切り替えと同じ仕組み） */
  | { kind: 'restart'; to: number }
) & {
  /** 録画中の番組で、まだ録画していない位置が選ばれたので、録画できている端の手前に寄せた */
  atLiveEdge?: true;
};

/**
 * 途中から始めたセッション・作りかけのセッションでの移動の判定。
 *  - セッションの始まりより手前：始め直す（1秒以内なら始まりに寄せる）
 *  - まだできていない位置でも、遠く（JUMP_AHEAD_SEC以上先）で、元の記録にその位置があれば：始め直す
 *  - それ以外はdecideSeekと同じ（できていれば移動、近い先なら待つ）
 *
 * @param targetSec 移動先（秒）
 * @param availability 見られる範囲
 * @param window セッションが映像を作れる範囲
 * @returns 移動の判定
 */
export function decideSessionSeek(
  targetSec: number,
  availability: Availability,
  window: SessionWindow,
): SessionSeekDecision {
  const target = clampTarget(targetSec, availability.totalSec);
  // 録画中の番組で、まだ録画していない位置（バーの全長は番組の終わりまで）は、録画できている端の手前に寄せる。
  // 寄せないと、録画がそこへ届くまで保留のまま再生が止まる
  const edge =
    window.readableSec === null
      ? null
      : Math.max(window.originSec, window.readableSec - READABLE_EDGE_SEC);
  if (edge !== null && target > edge) {
    const decision = decideSessionSeekWithin(edge, availability, window);
    return { ...decision, atLiveEdge: true };
  }
  return decideSessionSeekWithin(target, availability, window);
}

/**
 * {@link decideSessionSeek}の本体。移動先は全長と録画できている端に収めてある
 *
 * @param to 移動先（秒）
 * @param availability 見られる範囲
 * @param window セッションが映像を作れる範囲
 * @returns 移動の判定
 */
function decideSessionSeekWithin(
  to: number,
  availability: Availability,
  window: SessionWindow,
): SessionSeekDecision {
  if (to < window.originSec) {
    return window.originSec - to <= READY_MARGIN_SEC
      ? { kind: 'now', to: window.originSec }
      : { kind: 'restart', to };
  }
  const decision = decideSeek(to, availability);
  if (decision.kind === 'pending') {
    const readable = window.readableSec ?? availability.totalSec;
    const far = decision.to - availability.availableSec >= JUMP_AHEAD_SEC;
    if (far && decision.to <= readable - READABLE_EDGE_SEC)
      return { kind: 'restart', to: decision.to };
  }
  return decision;
}

/**
 * 保留中の移動が、いま実行できるようになったか
 *
 * @param pendingSec 保留中の移動先（秒）
 * @param availability 見られる範囲
 * @returns 実行できるときはtrue
 */
export function pendingResolved(pendingSec: number, availability: Availability): boolean {
  return decideSeek(pendingSec, availability).kind === 'now';
}

/**
 * 相対の移動（30秒戻る、など）の目的地
 *
 * @param positionSec いまの位置（秒）
 * @param deltaSec 動く秒数（負は戻る）
 * @param totalSec 全長（秒）
 * @returns 移動先（秒）
 */
export const relativeTarget = (positionSec: number, deltaSec: number, totalSec: number): number =>
  clampTarget(positionSec + deltaSec, totalSec);

/**
 * バーに置く割合（0〜1）
 *
 * @param sec 位置（秒）
 * @param totalSec 全長（秒）
 * @returns 割合。全長が分からないときは0
 */
export function fraction(sec: number, totalSec: number): number {
  if (!(totalSec > 0) || !Number.isFinite(sec)) return 0;
  return clamp(sec / totalSec, 0, 1);
}

/**
 * バーの位置（割合）から秒へ
 *
 * @param ratio バーの位置（0〜1）
 * @param totalSec 全長（秒）
 * @returns 位置（秒）
 */
export const secondsAt = (ratio: number, totalSec: number): number =>
  clampTarget(clamp(ratio, 0, 1) * totalSec, totalSec);

/** 指でバーをつまんだとみなす横の動き（px）。これより動かずに離したタップでは移動しない */
export const TOUCH_SCRUB_START_PX = 10;

/**
 * 指の操作で、バーをつまみ始めたか。バーの当たり（操作部の高さ）は広いので、映像を押すつもりの
 * タップがバーに当たって勝手に移動しないよう、指は横に動かしたときのみ移動する（マウスは押した位置へ移る）。
 *
 * @param startX 触れ始めたx座標（px）
 * @param x いまのx座標（px）
 * @returns つまみ始めたときはtrue
 */
export const touchScrubStarted = (startX: number, x: number): boolean =>
  Math.abs(x - startX) >= TOUCH_SCRUB_START_PX;

/**
 * 時刻の表示。全長が1時間以上なら`1:02:03`、それ未満なら`2:03`（いまの位置も同じ形にそろえる）。
 *
 * @param sec 表示する位置（秒）
 * @param totalSec 全長（秒）
 * @returns 表示する文字
 */
export function formatPlayTime(sec: number, totalSec: number): string {
  const whole = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return totalSec >= 3600 || h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

/** 速度の選択肢 */
export const PLAYBACK_SPEEDS = [1, 1.25, 1.5, 2] as const;
/** 選べる再生速度 */
export type PlaybackSpeed = (typeof PLAYBACK_SPEEDS)[number];

/**
 * 次の速度（最後まで行ったら最初へ）
 *
 * @param current いまの速度
 * @returns 次の速度
 */
export function nextSpeed(current: number): PlaybackSpeed {
  const index = PLAYBACK_SPEEDS.indexOf(current as PlaybackSpeed);
  return PLAYBACK_SPEEDS[(index + 1) % PLAYBACK_SPEEDS.length] ?? 1;
}

/**
 * 速度の表示の文字（`1.0x`、`1.25x`）
 *
 * @param speed 速度
 * @returns 表示する文字
 */
export const speedLabel = (speed: number): string => `${speed.toFixed(speed === 1.25 ? 2 : 1)}x`;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
