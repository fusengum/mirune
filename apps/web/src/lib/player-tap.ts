/**
 * 映像の面のタップの判定（スマホ）。副作用を持たない。
 *
 * 1回のタップは操作部の出し入れ、左半分のダブルタップは10秒戻る、右半分のダブルタップは10秒進む。
 * 1回目のタップはDOUBLE_TAP_MSのあいだ2回目を待ってから出し入れにする（待ちすぎると1回のタップが
 * 遅く感じるので300ミリ秒）。ダブルタップのあとCHAIN_MS以内に同じ側をタップすると、1回ごとに
 * さらに10秒重ねる（20秒、30秒…）。
 *
 * @see docs/design/playback.md §11.4
 * @module
 */

/** 1回目のタップから2回目を待つ長さ（ミリ秒） */
export const DOUBLE_TAP_MS = 300;
/** ダブルタップのあと、続けてのタップを重ねて進める長さ（最後のタップから、ミリ秒） */
export const TAP_CHAIN_MS = 700;
/** ダブルタップ1回で動く秒数 */
export const TAP_SEEK_SEC = 10;
/** 1回目と2回目のタップの位置のずれの上限（px）。これより離れていれば別のタップ */
export const TAP_SLOP_PX = 48;

/** 面の左半分か右半分か */
export type TapSide = 'left' | 'right';

/** 1回のタップ */
export interface Tap {
  /** 時刻（ミリ秒。performance.nowなど単調なもの） */
  at: number;
  /** 面の左端からの位置（px） */
  x: number;
  /** 面の上端からの位置（px） */
  y: number;
  /** 面の幅（px） */
  width: number;
}

/** タップの判定の状態 */
export interface TapState {
  /** 2回目を待っている1回目のタップ */
  pending: Tap | null;
  /** ダブルタップのあと、重ねて進めている最中 */
  chain: { side: TapSide; count: number; at: number } | null;
}

/** タップを受ける前の状態 */
export const INITIAL_TAP_STATE: TapState = { pending: null, chain: null };

/** タップに対する動き。操作部の出し入れを待つ、移動する */
export type TapAction =
  /** 1回目のタップ。DOUBLE_TAP_MS待って、2回目が来なければ操作部の出し入れ */
  | { kind: 'wait' }
  /** 移動する。shownSecは重ねた合計（表示用。「20秒」） */
  | { kind: 'seek'; side: TapSide; deltaSec: number; shownSec: number };

/**
 * 面のどちら側か。真ん中は右（進む）にする
 *
 * @param x 面の左端からの位置（px）
 * @param width 面の幅（px）
 * @returns 左か右
 */
export const tapSide = (x: number, width: number): TapSide => (x < width / 2 ? 'left' : 'right');

const distance = (a: Tap, b: Tap): number => Math.hypot(a.x - b.x, a.y - b.y);

/**
 * タップを1つ受けて、次の状態と行う動きを返す
 *
 * @param state いまの状態
 * @param tap 受けたタップ
 * @returns 次の状態と、行う動き
 */
export function onTap(state: TapState, tap: Tap): { state: TapState; action: TapAction } {
  const side = tapSide(tap.x, tap.width);

  // 重ねて進めている最中：同じ側なら1回のタップでさらに進める。反対側なら、その側で新しく始める
  if (state.chain !== null && tap.at - state.chain.at <= TAP_CHAIN_MS) {
    const count = state.chain.side === side ? state.chain.count + 1 : 1;
    return {
      state: { pending: null, chain: { side, count, at: tap.at } },
      action: seekAction(side, count),
    };
  }

  // 2回目：近い時刻と位置ならダブルタップ
  if (
    state.pending !== null &&
    tap.at - state.pending.at <= DOUBLE_TAP_MS &&
    distance(state.pending, tap) <= TAP_SLOP_PX
  ) {
    return {
      state: { pending: null, chain: { side, count: 1, at: tap.at } },
      action: seekAction(side, 1),
    };
  }

  // 1回目：待つ
  return { state: { pending: tap, chain: null }, action: { kind: 'wait' } };
}

/**
 * 待っていた1回目のタップが、2回目なしに時間切れになった
 *
 * @param state いまの状態
 * @returns 次の状態
 */
export const expirePendingTap = (state: TapState): TapState => ({ ...state, pending: null });

const seekAction = (side: TapSide, count: number): TapAction => ({
  kind: 'seek',
  side,
  deltaSec: side === 'left' ? -TAP_SEEK_SEC : TAP_SEEK_SEC,
  shownSec: count * TAP_SEEK_SEC,
});
