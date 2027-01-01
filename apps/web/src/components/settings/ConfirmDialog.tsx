/**
 * 取り消せない操作の確認ダイアログ。設定の全録の反映や、外した局のDR（放送画質）の削除などで使用する。
 *
 * @module
 */
'use client';

import { useEffect, useRef } from 'react';
import { useRestoreFocus } from '../useRestoreFocus';
import styles from './ConfirmDialog.module.css';
import shared from './Settings.module.css';

/**
 * 取り消せない操作の確認（全録の反映、外した局のDR（放送画質）の削除）。何が起きるかを文で書き、
 * 「はい／いいえ」で答える。PCは中央のカード、スマホは下から出るシート。Escといいえで閉じる。
 */
export function ConfirmDialog({
  open,
  title,
  items = [],
  lines,
  confirmLabel = 'はい',
  cancelLabel = 'いいえ',
  danger = false,
  busy = false,
  onConfirm,
  onCancel,
}: {
  /** 開いている */
  open: boolean;
  /** 見出し */
  title: string;
  /** 見出しの結果を並べる項目（文より前に出す） */
  items?: readonly string[];
  /** 確認の文（1行ずつ） */
  lines: readonly string[];
  /** 確定のボタンの文言 */
  confirmLabel?: string;
  /** 取り消しのボタンの文言 */
  cancelLabel?: string;
  /** 取り消せない削除など */
  danger?: boolean;
  /** 実行中。ボタンを止める */
  busy?: boolean;
  /** 「はい」を押したときに呼ぶ */
  onConfirm: () => void;
  /** 「いいえ」かEscで閉じるときに呼ぶ */
  onCancel: () => void;
}) {
  const first = useRef<HTMLButtonElement>(null);
  useRestoreFocus(open);
  useEffect(() => {
    if (!open) return;
    first.current?.focus();
    // キャプチャのフェーズで受けて止める。後ろの枠（番組の詳細のカードなど）もwindowでEscを拾うので、確認だけを閉じる
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      if (!busy) onCancel();
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open, busy, onCancel]);

  if (!open) return null;
  return (
    <>
      <div className={styles.backdrop} onClick={busy ? undefined : onCancel} aria-hidden="true" />
      <div className={styles.dialog} role="alertdialog" aria-modal="true" aria-label={title}>
        <div className={styles.handle} />
        <h2 className={styles.title}>{title}</h2>
        <div className={styles.body}>
          {items.length > 0 ? (
            <ul className={styles.items}>
              {items.map((item, index) => (
                <li key={index}>{item}</li>
              ))}
            </ul>
          ) : null}
          {lines.map((line, index) => (
            <p key={index} className={styles.line}>
              {line}
            </p>
          ))}
        </div>
        <div className={styles.actions}>
          <button
            type="button"
            className={`${shared.button} ${shared.primary} ${danger ? styles.dangerPrimary : ''}`}
            onClick={onConfirm}
            disabled={busy}
            aria-busy={busy}
          >
            {confirmLabel}
          </button>
          <button
            ref={first}
            type="button"
            className={shared.button}
            onClick={onCancel}
            disabled={busy}
          >
            {cancelLabel}
          </button>
        </div>
      </div>
    </>
  );
}
