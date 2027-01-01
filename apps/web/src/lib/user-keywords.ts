/**
 * 「気になるキーワード」の登録・取得。
 *
 * ユーザーごとの登録（DBの`user_keywords`）で、おすすめの画面の「キーワードに一致」が使う。予約も残すこともしない。
 * 追加・変更・削除の失敗は`error`のコードで返す（画面の言葉はrecommend-messages.tsの`keywordMessages`）。
 *
 * @see docs/design/recommendations.md §9.1
 * @module
 */
import { and, asc, count, eq, sql } from 'drizzle-orm';
import { type Database, userKeywords } from '@mirune/shared/db';
import { KEYWORD_LIMIT, checkKeyword } from './recommend-messages';

/** 登録済みのキーワード1件 */
export interface UserKeyword {
  id: number;
  keyword: string;
}

/** 追加・変更の結果。失敗は`error`のコードで返す */
export type KeywordResult =
  | { status: 'ok'; keyword: UserKeyword }
  | { status: 'error'; error: 'empty' | 'too_long' | 'duplicate' | 'limit' | 'not_found' };

/**
 * ユーザーのキーワードを登録順に返す
 *
 * @param db DB
 * @param userId ユーザーのID
 * @returns キーワードの一覧
 */
export async function listKeywords(db: Database, userId: number): Promise<UserKeyword[]> {
  return db
    .select({ id: userKeywords.id, keyword: userKeywords.keyword })
    .from(userKeywords)
    .where(eq(userKeywords.userId, userId))
    .orderBy(asc(userKeywords.createdAt), asc(userKeywords.id));
}

/**
 * 同じ文字（大文字小文字・全角半角の違いも同じとみなす）のキーワードがすでにあるか
 *
 * @param db DB
 * @param userId ユーザーのID
 * @param keyword 調べるキーワード
 * @param exceptId 比べる対象から外すキーワードのID（変更のとき。追加ならnull）
 * @returns 重複があれば`true`
 */
async function isDuplicate(
  db: Database,
  userId: number,
  keyword: string,
  exceptId: number | null,
): Promise<boolean> {
  const rows = await listKeywords(db, userId);
  const key = keyword.normalize('NFKC').toLowerCase();
  return rows.some((r) => r.id !== exceptId && r.keyword.normalize('NFKC').toLowerCase() === key);
}

/**
 * キーワードを追加する
 *
 * @param db DB
 * @param userId ユーザーのID
 * @param raw 入力された値（検査する）
 * @returns 追加したキーワード。空・長すぎ・重複・上限は`error`
 */
export async function addKeyword(
  db: Database,
  userId: number,
  raw: unknown,
): Promise<KeywordResult> {
  const checked = checkKeyword(raw);
  if (!checked.ok) return { status: 'error', error: checked.error };
  const [total] = await db
    .select({ n: count() })
    .from(userKeywords)
    .where(eq(userKeywords.userId, userId));
  if ((total?.n ?? 0) >= KEYWORD_LIMIT) return { status: 'error', error: 'limit' };
  if (await isDuplicate(db, userId, checked.keyword, null)) {
    return { status: 'error', error: 'duplicate' };
  }
  const [row] = await db
    .insert(userKeywords)
    .values({ userId, keyword: checked.keyword })
    .onConflictDoNothing()
    .returning({ id: userKeywords.id, keyword: userKeywords.keyword });
  return row === undefined
    ? { status: 'error', error: 'duplicate' }
    : { status: 'ok', keyword: row };
}

/**
 * キーワードを変更する
 *
 * @param db DB
 * @param userId ユーザーのID
 * @param id 変更するキーワードのID
 * @param raw 入力された値（検査する）
 * @returns 変更後のキーワード。空・長すぎ・重複・見つからないは`error`
 */
export async function updateKeyword(
  db: Database,
  userId: number,
  id: number,
  raw: unknown,
): Promise<KeywordResult> {
  const checked = checkKeyword(raw);
  if (!checked.ok) return { status: 'error', error: checked.error };
  if (await isDuplicate(db, userId, checked.keyword, id)) {
    return { status: 'error', error: 'duplicate' };
  }
  const [row] = await db
    .update(userKeywords)
    .set({ keyword: checked.keyword, updatedAt: sql`now()` })
    .where(and(eq(userKeywords.id, id), eq(userKeywords.userId, userId)))
    .returning({ id: userKeywords.id, keyword: userKeywords.keyword });
  return row === undefined
    ? { status: 'error', error: 'not_found' }
    : { status: 'ok', keyword: row };
}

/**
 * 削除する。なければ何もしない（何度呼んでも同じ）
 *
 * @param db DB
 * @param userId ユーザーのID
 * @param id 削除するキーワードのID
 */
export async function deleteKeyword(db: Database, userId: number, id: number): Promise<void> {
  await db
    .delete(userKeywords)
    .where(and(eq(userKeywords.id, id), eq(userKeywords.userId, userId)));
}
