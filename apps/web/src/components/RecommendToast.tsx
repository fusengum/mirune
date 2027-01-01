/**
 * おすすめの画面のトースト（取り消せる操作のあとに出す）。
 *
 * @module
 */
'use client';

import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { UNDO } from '../lib/recommend-messages';
import styles from './Recommend.module.css';

/** トースト：取り消せる操作のあとに数秒出る。「取り消す」を押すと元に戻す（何もしなければ消える） */
export function RecommendToast({
  message,
  onUndo,
  onDismiss,
  ms = 8000,
}: {
  /** 表示する文 */
  message: string;
  /** 「取り消す」を押した */
  onUndo: () => void;
  /** 何もしないまま時間が過ぎた */
  onDismiss: () => void;
  /** 表示している時間（ミリ秒） */
  ms?: number;
}) {
  useEffect(() => {
    const timer = setTimeout(onDismiss, ms);
    return () => {
      clearTimeout(timer);
    };
  }, [onDismiss, ms]);
  return createPortal(
    <div className={styles.toast} role="status">
      <span>{message}</span>
      <button type="button" onClick={onUndo}>
        {UNDO}
      </button>
    </div>,
    document.body,
  );
}
