/**
 * 面（PCは中央のカード、スマホは下からのシート）。ユーザーの追加・変更・PINの確認で使う。
 *
 * @module
 */
'use client';

import { type ReactNode, useEffect } from 'react';
import dialogStyles from '../settings/ConfirmDialog.module.css';
import { useRestoreFocus } from '../useRestoreFocus';

/** 面（PCは中央のカード、スマホは下からのシート）。後ろの暗い面・Escで閉じる */
export function Sheet({
  title,
  onClose,
  busy = false,
  children,
}: {
  /** 面の見出し（読み上げの名前にも使う） */
  title: string;
  /** 閉じるときに呼ぶ */
  onClose: () => void;
  /** 送信中。Escと後ろの面では閉じない */
  busy?: boolean;
  /** 面の中身 */
  children: ReactNode;
}) {
  useRestoreFocus();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      if (!busy) onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
    };
  }, [busy, onClose]);
  return (
    <>
      <div
        className={dialogStyles.backdrop}
        onClick={busy ? undefined : onClose}
        aria-hidden="true"
      />
      <div className={dialogStyles.dialog} role="dialog" aria-modal="true" aria-label={title}>
        <div className={dialogStyles.handle} />
        <h2 className={dialogStyles.title}>{title}</h2>
        {children}
      </div>
    </>
  );
}
