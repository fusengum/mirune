/**
 * 一覧が空のときの案内の文。
 *
 * @module
 */

import type { ReactNode } from 'react';
import styles from './EmptyState.module.css';

/** 一覧が空のときの案内の文を表示する。 */
export function EmptyState({
  children,
}: {
  /** 案内の文 */
  children: ReactNode;
}) {
  return <p className={styles.empty}>{children}</p>;
}
