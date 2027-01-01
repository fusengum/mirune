/**
 * 検索の結果のサムネイルの並び。検索の画面（`/search`）で使用する。
 *
 * @see docs/design/search-browse.md §4.3
 * @module
 */
import type { ReactNode } from 'react';

/** 検索の結果のサムネイルの並び。PCは1枚の最小幅232px前後で列が増え、スマホは2列 */
export function SearchGrid({
  label,
  children,
}: {
  /** リストのアクセシビリティ名 */
  label: string;
  /** 並べるサムネイルの項目 */
  children: ReactNode;
}) {
  return (
    <ul
      aria-label={label}
      className="m-0 grid list-none grid-cols-2 gap-x-2.5 gap-y-4 p-0 pc:grid-cols-[repeat(auto-fill,minmax(232px,1fr))] pc:gap-x-4 pc:gap-y-5"
    >
      {children}
    </ul>
  );
}
