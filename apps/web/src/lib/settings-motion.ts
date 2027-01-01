/**
 * イマーシブの設定の、中身の入れ替わりの向き（副作用なし）。
 *
 * 目次で下の項目へ移ると中身は下から、上の項目へ移ると上から入る。前の項目が分からないとき（最初に開いたとき）は下から。
 *
 * @see docs/design/immersive-mode.md §3.8
 * @module
 */

/** 中身が入ってくる向き */
export type SlideFrom = 'below' | 'above';

/**
 * 中身が入ってくる向きを決める。
 *
 * @param previous - 前の項目の並びの番号。最初に開いたときはnull
 * @param next - 移る先の項目の並びの番号
 * @returns 入ってくる向き
 */
export function slideFrom(previous: number | null, next: number): SlideFrom {
  return previous !== null && next < previous ? 'above' : 'below';
}
