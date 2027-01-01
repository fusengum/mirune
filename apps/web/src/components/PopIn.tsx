/**
 * 「残す」などを押した直後に現れたマーカーを、弾ませて表示するラッパー。
 * 録画一覧・番組の詳細・イマーシブの表示で使用する。
 *
 * @module
 */
'use client';

import { type ReactNode, useState } from 'react';
import { isPopArmed } from '../lib/pop';
import styles from './PopIn.module.css';

/**
 * マーカーが付いたとき弾んで現れる（`--motion-pop`）。「残す」などを押した直後（`lib/pop.ts`）に作られたときだけ弾み、
 * ページを開いたときのマーカーや、自動の更新で現れたマーカーは動かさない。最初の描画（サーバーとブラウザ）では弾ませない。
 * `immersiveOnly`は、イマーシブの表示のときだけ弾ませる（予約のマーカー。通常の表示の動きは変えない）
 */
export function PopIn({
  children,
  immersiveOnly = false,
}: {
  /** 弾ませる対象 */
  children: ReactNode;
  /** イマーシブの表示のときだけ弾ませる */
  immersiveOnly?: boolean;
}) {
  const [pop] = useState(isPopArmed);
  if (!pop) return <span className={styles.still}>{children}</span>;
  return <span className={immersiveOnly ? styles.popImmersive : styles.pop}>{children}</span>;
}
