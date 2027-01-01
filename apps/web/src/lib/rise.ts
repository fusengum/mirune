/**
 * 一覧の要素が順に現れる動き（`styles/motion.css`の`.rise`）に渡す番号を作る。
 *
 * @see docs/design/motion.md
 * @module
 */
import type { CSSProperties } from 'react';

/** 間隔を空けて現れる個数の上限。これ以降の要素は10番目と同時に現れる（`styles/motion.css`の`min(…, 10)`と同じ値） */
export const RISE_STAGGER_LIMIT = 10;

/**
 * 順に現れる動き（`styles/motion.css`の`.rise`）に渡す番号。
 * 負や小数や、限りのない数は0に直す（CSSの`calc`に不正な値を渡さない）
 *
 * @param index - 要素の並びの番号（0から）
 * @returns `--rise-i`を設定したスタイル
 */
export function riseStyle(index: number): CSSProperties {
  const i = Number.isFinite(index)
    ? Math.min(Math.max(Math.trunc(index), 0), RISE_STAGGER_LIMIT)
    : 0;
  return { '--rise-i': i } as CSSProperties;
}
