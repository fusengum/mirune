/**
 * 検索の画面で共通に使うTailwindのクラス。サーバーとクライアントの部品の両方から読むため、`'use client'`の外に置く。
 *
 * @see docs/design/search-browse.md §7
 * @module
 */

/** ピル形の選択（検索する場所・再生できるもののみ） */
export const PILL =
  'inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-pill border border-border bg-surface px-4 text-small text-body max-pc:min-h-11 [&>input]:size-4 [&>input]:accent-[var(--color-action)]';
