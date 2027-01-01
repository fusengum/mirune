/**
 * 状態を示すバッジ。番組の状態、画質、字幕、予約などの表示で共通に使う。
 *
 * @see docs/design/cm-detection.md §4.18
 * @see docs/design/reservation.md §8.1
 * @module
 */

import type { ReactNode } from 'react';
import styles from './Badge.module.css';

/**
 * 保存＝緑、放送画質＝橙、変換できませんでした＝赤、標準・長時間などの画質や字幕＝枠だけ、
 * CMスキップ＝再生画面のCMの区間の色の枠、
 * 字幕の一致（検索の「字幕 3場面」）＝薄い橙の面、
 * 予約＝操作の青の枠（「残す」の緑と見分ける）
 */
export type BadgeTone = 'plain' | 'keep' | 'broadcast' | 'danger' | 'cm' | 'reserve' | 'caption';

/** バッジ。色は`tone`で決まる。 */
export function Badge({
  tone = 'plain',
  className,
  children,
}: {
  /** 色の種類 */
  tone?: BadgeTone;
  /** 置く場所に合わせた大きさや表示の調整（色は変えない） */
  className?: string | undefined;
  /** バッジの文言 */
  children: ReactNode;
}) {
  const classes = [styles.badge, styles[tone], className].filter((name) => name !== undefined);
  return <span className={classes.join(' ')}>{children}</span>;
}
