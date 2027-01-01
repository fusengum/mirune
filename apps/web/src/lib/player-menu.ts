/**
 * 選択の一覧のメニューを、プレーヤーの枠に収める位置の計算（副作用なし）。
 *
 * @module
 */

/** 一覧とプレーヤーの端のあいだに空ける幅（CSSの画素） */
export const MENU_EDGE_GAP_PX = 8;

/** 横方向の範囲 */
interface Span {
  /** 左端（CSSの画素） */
  left: number;
  /** 右端（CSSの画素） */
  right: number;
}

/**
 * 操作部の選択の一覧を、枠（プレーヤー）の中に収めるために横へずらす量（CSSの画素。正は右へ）。
 * 左にはみ出すときは右へ、右にはみ出すときは左へずらす。枠より広い一覧は左の端にそろえる。副作用なし
 *
 * @param menu 一覧の範囲
 * @param frame 枠（プレーヤー）の範囲
 * @param gap 枠の端とのあいだに空ける幅（CSSの画素）
 * @returns ずらす量（CSSの画素。正は右へ）
 */
export function menuShift(menu: Span, frame: Span, gap = MENU_EDGE_GAP_PX): number {
  const minLeft = frame.left + gap;
  const maxRight = frame.right - gap;
  if (menu.left < minLeft) return Math.round(minLeft - menu.left);
  if (menu.right > maxRight) {
    const shift = maxRight - menu.right;
    // 左へずらすと左の端を越えるときは、左の端にそろえる
    return Math.round(Math.max(shift, minLeft - menu.left));
  }
  return 0;
}
