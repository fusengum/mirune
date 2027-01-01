/**
 * 全録の状態のバナーの「確認しました」ボタン。ホームの通常・イマーシブで共通に使う。
 *
 * `POST /api/me/dismiss-status-alerts`を呼ぶ。
 *
 * @module
 */

'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import {
  STATUS_DISMISS_ARIA,
  STATUS_DISMISS_FAILED,
  STATUS_DISMISS_LABEL,
} from '../lib/home-messages';
import { STATUS_CHANGED_EVENT } from '../lib/status-bell';
import styles from './DismissAlertButton.module.css';

/**
 * 全録の状態のバナーの「確認しました」。その内容のバナーのみ、このユーザーの画面から消える（新しい異常は、また出る）。
 * 色はバナーに合わせる（currentColor）。ホームの2つの表示（通常・イマーシブ）で共通
 */
export function DismissAlertButton({
  keys,
  className,
  onDone,
  ariaLabel = STATUS_DISMISS_ARIA,
}: {
  /** ボタンの読み上げの名前。既定は全録の状態の知らせ */
  ariaLabel?: string;
  /** 確認した異常のキー */
  keys: string[];
  /** 置く場所に合わせた配置の調整 */
  className?: string | undefined;
  /** 記録できたあとに呼ぶ（画面の再読み込みに加えて、呼び出し側の表示を更新したいとき） */
  onDone?: (() => void) | undefined;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [pending, startRefresh] = useTransition();
  const [failed, setFailed] = useState(false);
  const working = busy || pending;

  const dismiss = async () => {
    setBusy(true);
    setFailed(false);
    try {
      const response = await fetch('/api/me/dismiss-status-alerts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ keys }),
      });
      if (!response.ok) {
        setFailed(true);
        return;
      }
      startRefresh(() => {
        router.refresh();
      });
      // ほかの場所にある全録の状態のアイコンも、すぐ読み直す
      window.dispatchEvent(new Event(STATUS_CHANGED_EVENT));
      onDone?.();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className={`${styles.wrap} ${className ?? ''}`}>
      <button
        type="button"
        className={styles.button}
        aria-label={ariaLabel}
        disabled={working}
        aria-busy={working}
        onClick={() => {
          void dismiss();
        }}
      >
        {STATUS_DISMISS_LABEL}
      </button>
      {failed ? (
        <span role="alert" className={styles.error}>
          {STATUS_DISMISS_FAILED}
        </span>
      ) : null}
    </span>
  );
}
