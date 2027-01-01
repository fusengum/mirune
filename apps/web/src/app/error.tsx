/**
 * 画面の表示中に失敗したときのエラー画面（Next.jsの`error.tsx`）。
 *
 * @module
 */
'use client';

import {
  RENDER_FAILED_BUTTON,
  RENDER_FAILED_TEXT,
  RENDER_FAILED_TITLE,
} from '../lib/error-messages';
import buttonStyles from '../components/LinkButton.module.css';
import styles from '../components/NotFoundView.module.css';

/** 画面の表示中に失敗したときの画面（データベースの再起動中など）。もう一度読み込めるようにする */
export default function ErrorPage({
  reset,
}: {
  /** 表示中に起きた例外 */
  error: Error;
  /** 表示をもう一度試みる関数 */
  reset: () => void;
}) {
  return (
    <main className={styles.page}>
      <h1 className={styles.heading}>{RENDER_FAILED_TITLE}</h1>
      <p className={styles.text}>{RENDER_FAILED_TEXT}</p>
      <button
        type="button"
        className={`${buttonStyles.button} ${buttonStyles.primary}`}
        onClick={reset}
      >
        {RENDER_FAILED_BUTTON}
      </button>
    </main>
  );
}
