/**
 * 検索の画面の決まり（副作用なし）。
 *
 * @see docs/design/search-browse.md §4.1
 * @see docs/design/search-browse.md §4.2
 * @module
 */
import type { SavedSearch } from './saved-searches';
import { type SearchFilter, isSearching, savedSearchQuery } from './search';

/**
 * 結果の上の段（件数・並び・表示・保存）を出すかを決める。語か条件で探しているときに出す。
 *
 * @param filter - 今の検索の条件
 * @returns 出すときtrue
 */
export const showResultHead = (filter: SearchFilter): boolean => isSearching(filter);

/**
 * 今の条件と同じよく検索する条件の番号を探す（選択中のラベルにする）。
 *
 * @param saved - よく検索する条件
 * @param filter - 今の検索の条件
 * @returns 同じ条件の番号。なければnull
 */
export function currentSavedId(saved: readonly SavedSearch[], filter: SearchFilter): number | null {
  const query = savedSearchQuery(filter);
  if (query === '') return null;
  return saved.find((s) => s.query === query)?.id ?? null;
}
