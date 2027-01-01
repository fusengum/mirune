/**
 * 検索の「よく検索する条件」の読み書き。表は`user_saved_searches`。
 *
 * ユーザーごとで、自分の分のみを扱う。失敗は`error`のコードで返す
 * （画面の言葉は`search-messages.ts`の`savedSearchMessages`）。
 *
 * @see docs/design/search-browse.md §6
 * @module
 */
import { and, asc, count, eq, max, sql } from 'drizzle-orm';
import { type Database, userSavedSearches } from '@mirune/shared/db';
import type { SearchFilter } from './search';
import {
  SAVED_SEARCH_DEFAULT_NAME,
  SAVED_SEARCH_LIMIT,
  SAVED_SEARCH_NAME_MAX,
} from './search-messages';

/** よく検索する条件 */
export interface SavedSearch {
  id: number;
  /** 利用者が付けた名前 */
  name: string;
  /** 検索の条件（`savedSearchQuery`の文字） */
  query: string;
}

/** よく検索する条件の操作の失敗の種類 */
export type SavedSearchError =
  'empty' | 'too_long' | 'duplicate' | 'limit' | 'not_found' | 'invalid';

/** 追加・名前の変更の結果。成功したら保存した条件を持つ */
export type SavedSearchResult =
  { status: 'ok'; saved: SavedSearch } | { status: 'error'; error: SavedSearchError };

/** 削除・並べ替えの結果 */
export type SavedSearchDone = { status: 'ok' } | { status: 'error'; error: SavedSearchError };

const cut = (text: string): string => Array.from(text).slice(0, SAVED_SEARCH_NAME_MAX).join('');

/**
 * よく検索する条件の名前を確かめる。前後の空白を除き、空と長すぎる名前を断る。
 *
 * @param raw - 入力された名前
 * @returns 使える名前、または断る理由
 */
export function checkSavedSearchName(
  raw: unknown,
): { ok: true; name: string } | { ok: false; error: 'empty' | 'too_long' } {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (name === '') return { ok: false, error: 'empty' };
  if (Array.from(name).length > SAVED_SEARCH_NAME_MAX) return { ok: false, error: 'too_long' };
  return { ok: true, name };
}

/**
 * 保存するときに最初に入れておく名前を作る。語があれば語、なければジャンル。局があれば「・局名」を足す。
 *
 * @param filter - 今の検索の条件
 * @param channelName - 条件の局の名前。局を決めていなければnull
 * @param genreLabel - 条件のジャンルの名前。決めていなければnull
 * @returns 最初の名前
 */
export function defaultSavedSearchName(
  filter: SearchFilter,
  channelName: string | null,
  genreLabel: string | null,
): string {
  const head = filter.raw.trim() !== '' ? filter.raw.trim() : genreLabel;
  const parts = [head, channelName].filter((part): part is string => part !== null && part !== '');
  return parts.length === 0 ? SAVED_SEARCH_DEFAULT_NAME : cut(parts.join('・'));
}

const columns = {
  id: userSavedSearches.id,
  name: userSavedSearches.name,
  query: userSavedSearches.query,
};

/**
 * 自分のよく検索する条件を、並びの順に読む。
 *
 * @param db - DBの接続
 * @param userId - ユーザーの番号
 * @returns よく検索する条件
 */
export async function listSavedSearches(db: Database, userId: number): Promise<SavedSearch[]> {
  return db
    .select(columns)
    .from(userSavedSearches)
    .where(eq(userSavedSearches.userId, userId))
    .orderBy(asc(userSavedSearches.sortOrder), asc(userSavedSearches.id));
}

/**
 * 末尾に足す。空の条件は保存しない。
 *
 * @param db - DBの接続
 * @param userId - ユーザーの番号
 * @param rawName - 入力された名前
 * @param query - `savedSearchQuery`の文字
 * @returns 保存した条件。名前・数の上限・重複で断ったときは理由
 */
export async function addSavedSearch(
  db: Database,
  userId: number,
  rawName: unknown,
  query: string,
): Promise<SavedSearchResult> {
  const checked = checkSavedSearchName(rawName);
  if (!checked.ok) return { status: 'error', error: checked.error };
  if (query === '') return { status: 'error', error: 'invalid' };
  const mine = eq(userSavedSearches.userId, userId);
  const [stats] = await db
    .select({ n: count(), last: max(userSavedSearches.sortOrder) })
    .from(userSavedSearches)
    .where(mine);
  if ((stats?.n ?? 0) >= SAVED_SEARCH_LIMIT) return { status: 'error', error: 'limit' };
  const [row] = await db
    .insert(userSavedSearches)
    .values({ userId, name: checked.name, query, sortOrder: (stats?.last ?? -1) + 1 })
    .onConflictDoNothing()
    .returning(columns);
  return row === undefined ? { status: 'error', error: 'duplicate' } : { status: 'ok', saved: row };
}

/**
 * 名前を変える。
 *
 * @param db - DBの接続
 * @param userId - ユーザーの番号
 * @param id - よく検索する条件の番号
 * @param rawName - 入力された新しい名前
 * @returns 変えた条件。自分の条件でなければ`not_found`
 */
export async function renameSavedSearch(
  db: Database,
  userId: number,
  id: number,
  rawName: unknown,
): Promise<SavedSearchResult> {
  const checked = checkSavedSearchName(rawName);
  if (!checked.ok) return { status: 'error', error: checked.error };
  const [row] = await db
    .update(userSavedSearches)
    .set({ name: checked.name, updatedAt: sql`now()` })
    .where(and(eq(userSavedSearches.id, id), eq(userSavedSearches.userId, userId)))
    .returning(columns);
  return row === undefined ? { status: 'error', error: 'not_found' } : { status: 'ok', saved: row };
}

/**
 * 削除する。
 *
 * @param db - DBの接続
 * @param userId - ユーザーの番号
 * @param id - よく検索する条件の番号
 * @returns 結果。自分の条件でなければ`not_found`
 */
export async function removeSavedSearch(
  db: Database,
  userId: number,
  id: number,
): Promise<SavedSearchDone> {
  const rows = await db
    .delete(userSavedSearches)
    .where(and(eq(userSavedSearches.id, id), eq(userSavedSearches.userId, userId)))
    .returning({ id: userSavedSearches.id });
  return rows.length === 0 ? { status: 'error', error: 'not_found' } : { status: 'ok' };
}

/**
 * 並べ替える。
 *
 * @param db - DBの接続
 * @param userId - ユーザーの番号
 * @param ids - 自分のよく検索する条件の番号のすべてを、新しい並びにしたもの。過不足があれば`invalid`
 * @returns 結果
 */
export async function reorderSavedSearches(
  db: Database,
  userId: number,
  ids: readonly number[],
): Promise<SavedSearchDone> {
  const current = (await listSavedSearches(db, userId)).map((s) => s.id);
  const same =
    ids.length === current.length &&
    new Set(ids).size === ids.length &&
    ids.every((id) => current.includes(id));
  if (!same) return { status: 'error', error: 'invalid' };
  await db.transaction(async (tx) => {
    for (const [index, id] of ids.entries()) {
      await tx
        .update(userSavedSearches)
        .set({ sortOrder: index, updatedAt: sql`now()` })
        .where(and(eq(userSavedSearches.id, id), eq(userSavedSearches.userId, userId)));
    }
  });
  return { status: 'ok' };
}
