/**
 * 番組の詳細の「詳しい内容を表示」。開閉する枠を提供する。
 *
 * @see docs/design/immersive-mode.md §24
 * @module
 */

'use client';

import { type ReactNode, useId, useState } from 'react';
import styles from './DetailMoreInfo.module.css';

/**
 * 番組の詳細の、番組内容・出演者などの詳しい内容。長いので閉じて始め、「詳しい内容を表示」で開く
 * （再生画面の番組情報の「番組情報を表示」と同じ形）
 */
export function DetailMoreInfo({
  children,
}: {
  /** 開いたときに表示する詳しい内容 */
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className={styles.more}>
      <button
        type="button"
        className={styles.toggle}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          setOpen((value) => !value);
        }}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" className={open ? styles.chevronUp : ''}>
          <path d="M6 9l6 6 6-6" />
        </svg>
        {open ? '詳しい内容を閉じる' : '詳しい内容を表示'}
      </button>
      <div id={id} hidden={!open}>
        {children}
      </div>
    </div>
  );
}
