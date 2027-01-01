/**
 * 一覧から1つ開いた画面の上に置く、戻るリンクのバー。
 *
 * @see docs/design/layout.md
 * @module
 */

import Link from 'next/link';
import type { MouseEventHandler } from 'react';
import styles from './BackBand.module.css';

/**
 * 戻るリンク。一覧から1つ開いた画面（再生、毎回残すシリーズ、毎回予約、おすすめの「すべてを表示」、設定の各項目）は、
 * どれもこれを`AppShell`の`band`に渡す。
 * PCは本文の上に戻るリンクだけを置き、左の端を本文の端にそろえる（補足の文は画面の側で別の場所に出す）。
 * スマホは画面のいちばん上の白いバー（高さ52px）で、戻るリンクに続けて補足の文。
 */
export function BackBand({
  href,
  label,
  note = null,
  phoneOnly = false,
  onClick,
}: {
  /** 戻る先 */
  href: string;
  /** 戻る先の名前（「番組表」「録画一覧」） */
  label: string;
  /** スマホのバーに出す補足の文（局と日時など） */
  note?: string | null;
  /** PCでは出さない（設定。左の目次から移れる） */
  phoneOnly?: boolean;
  /** クリックの動き（再生画面が`router.back()`にするため） */
  onClick?: MouseEventHandler<HTMLAnchorElement>;
}) {
  return (
    <div className={`${styles.band} ${phoneOnly ? styles.phoneOnly : ''}`}>
      <Link href={href} className={styles.back} {...(onClick ? { onClick } : {})}>
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M15 18l-6-6 6-6" />
        </svg>
        {label}
      </Link>
      {note === null ? null : <p className={styles.note}>{note}</p>}
    </div>
  );
}
