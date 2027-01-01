/**
 * おすすめの画面の段（見出し・「すべてを表示」・行の並び）。ホームと「おすすめ」の画面で使用する。
 *
 * @module
 */
import Link from 'next/link';
import type { ReactNode } from 'react';
import { SHOW_ALL } from '../lib/recommend-messages';
import styles from './Recommend.module.css';

/** 段の見出しのアイコン（24x24の線画のパス）。おすすめ＝星、よく見る＝テレビ、キーワード＝ふきだし、スキ＝ハート */
export const COLUMN_ICON = {
  liked: 'M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z',
  pick: 'M12 2l3 7h7l-5.5 4.5 2 7.5L12 16.5 5.5 21l2-7.5L2 9h7z',
  genre: 'M4 6h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2zM8 2l4 4 4-4',
  keyword: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2zM8 9h8M8 13h5',
} as const;

/**
 * 段：見出し（アイコンの背景にジャンルの色）、その下の行（左にリンク、右に「すべてを表示」）、
 * 注記や空の案内、行。空の段（`allHref`がnull）は「すべてを表示」を出さない。
 */
export function RecommendColumn({
  title,
  tone,
  iconPath,
  allHref,
  bandLeft,
  note,
  children,
}: {
  /** 段の見出し */
  title: string;
  /** アイコンの背景の色：`pick`、`keyword`、またはジャンルの色（`drama`など） */
  tone: string;
  /** 見出しのアイコンのパス（`COLUMN_ICON`） */
  iconPath: string;
  /** 「すべてを表示」の移動先。空の段はnull（出さない） */
  allHref: string | null;
  /** 見出しの下の行の左（「キーワードを編集」のボタンなど） */
  bandLeft?: ReactNode;
  /** 行の前の注記・空の案内 */
  note?: ReactNode;
  /** 行（`li`）の並び。なければ一覧を出さない */
  children?: ReactNode;
}) {
  return (
    <section className={styles.col} aria-label={title}>
      <h2 className={styles.colHead}>
        <span className={styles.colIcon} data-tone={tone}>
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d={iconPath} />
          </svg>
        </span>
        <span className={styles.colTitle}>{title}</span>
      </h2>
      <div className={styles.colBand}>
        {bandLeft ?? null}
        {allHref === null ? null : (
          <Link href={allHref} className={styles.showAll}>
            {SHOW_ALL}
          </Link>
        )}
      </div>
      {note ?? null}
      {children === undefined ? null : <ul className={styles.list}>{children}</ul>}
    </section>
  );
}
