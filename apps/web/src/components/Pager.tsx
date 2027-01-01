/**
 * 一覧の前へ・次へのページ送り。
 *
 * @module
 */

import Link from 'next/link';
import styles from './Pager.module.css';

interface Props {
  /** いま開いているページ（1から） */
  page: number;
  /** ページの数 */
  pageCount: number;
  /** ページ番号から、そのページへのリンク先を作る（絞り込みの条件を引き継ぐ） */
  hrefFor: (page: number) => string;
}

/** 前へ・次へのページ送り。1ページしかなければ何も出さない */
export function Pager({ page, pageCount, hrefFor }: Props) {
  if (pageCount <= 1) return null;
  return (
    <nav className={styles.pager} aria-label="ページ送り">
      {page > 1 ? (
        <Link href={hrefFor(page - 1)} className={styles.link} rel="prev">
          前へ
        </Link>
      ) : (
        <span className={`${styles.link} ${styles.off}`} aria-disabled="true">
          前へ
        </span>
      )}
      <span className={styles.status}>
        {page} / {pageCount}ページ
      </span>
      {page < pageCount ? (
        <Link href={hrefFor(page + 1)} className={styles.link} rel="next">
          次へ
        </Link>
      ) : (
        <span className={`${styles.link} ${styles.off}`} aria-disabled="true">
          次へ
        </span>
      )}
    </nav>
  );
}
