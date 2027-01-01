/**
 * おすすめの画面のシート（シリーズの回の一覧、気になるキーワード）。
 *
 * @module
 */
'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CLOSE } from '../lib/recommend-messages';
import styles from './Recommend.module.css';
import { useRestoreFocus } from './useRestoreFocus';

/**
 * おすすめの画面のシート（シリーズの回の一覧、気になるキーワード）。PCは画面の中央、スマホは下から出る。
 * 後ろの暗い背景・「閉じる」・Escで閉じる。描く場所はbody（MoreTabと同じ）。
 */
export function RecommendSheet({
  title,
  onClose,
  busy = false,
  children,
}: {
  /** シートの見出し */
  title: string;
  /** 閉じる */
  onClose: () => void;
  /** 送信中。Escと後ろの背景では閉じない */
  busy?: boolean;
  /** シートの内容 */
  children: ReactNode;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useRestoreFocus();
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      if (!busy) onClose();
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
    };
  }, [busy, onClose]);

  return createPortal(
    <>
      <div
        className={styles.sheetBackdrop}
        onClick={busy ? undefined : onClose}
        aria-hidden="true"
      />
      <div className={styles.sheet} role="dialog" aria-modal="true" aria-label={title}>
        <div className={styles.handle} />
        <div className={styles.sheetHead}>
          <h2 className={styles.sheetTitle}>{title}</h2>
          <button ref={closeRef} type="button" className={styles.button} onClick={onClose}>
            {CLOSE}
          </button>
        </div>
        {children}
      </div>
    </>,
    document.body,
  );
}
