/**
 * ボタンの見た目のリンク。
 *
 * @module
 */

import Link from 'next/link';
import type { ReactNode } from 'react';
import styles from './LinkButton.module.css';

/** 操作の色の塗りつぶし（再生する）か、枠だけ（それ以外）のボタンの見た目のリンク。 */
export function LinkButton({
  href,
  variant = 'secondary',
  compact = false,
  plain = false,
  children,
}: {
  /** 行き先のURL */
  href: string;
  /** 塗りつぶし（再生する）か、枠だけ */
  variant?: 'primary' | 'secondary';
  /** バーの中に置く、少し低い形 */
  compact?: boolean;
  /** ページではなく、303で送る口へ行く（画面の中の移動にしない） */
  plain?: boolean;
  /** ボタンの文言 */
  children: ReactNode;
}) {
  const className = `${styles.button} ${styles[variant]} ${compact ? styles.compact : ''}`;
  if (plain) {
    return (
      <a href={href} className={className}>
        {children}
      </a>
    );
  }
  return (
    <Link href={href} className={className}>
      {children}
    </Link>
  );
}
