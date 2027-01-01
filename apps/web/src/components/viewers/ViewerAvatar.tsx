/**
 * ユーザーの丸（色と名前の1文字目）。
 *
 * @module
 */
import type { CSSProperties } from 'react';
import type { ViewerColor } from '@mirune/shared/db';
import styles from './Viewers.module.css';

const LOCK_PATH = 'M5 11h14v9H5zM8 11V8a4 4 0 0 1 8 0v3';

/** 人の丸。色と名前の1文字目（色だけで見分けさせない）。PINのある人は鍵のアイコン付き */
export function ViewerAvatar({
  name,
  color,
  size,
  locked = false,
}: {
  /** ユーザーの名前（1文字目を出す） */
  name: string;
  /** 丸の色 */
  color: ViewerColor;
  /** px。省くと既定（32） */
  size?: number;
  /** PINがあるか（鍵のアイコンを付ける） */
  locked?: boolean;
}) {
  return (
    <span
      className={styles.avatar}
      data-color={color}
      style={size === undefined ? undefined : ({ '--s': `${size}px` } as CSSProperties)}
      aria-hidden="true"
    >
      {Array.from(name)[0] ?? ''}
      {locked ? (
        <span className={styles.lock}>
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d={LOCK_PATH} />
          </svg>
        </span>
      ) : null}
    </span>
  );
}
