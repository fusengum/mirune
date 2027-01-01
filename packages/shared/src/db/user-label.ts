/**
 * 画面に出すユーザーの名前。
 *
 * @see docs/design/users.md §2
 * @module
 */
import { sql } from 'drizzle-orm';
import { users } from './schema';

/** 画面に出すユーザーの名前（SQL）。`display_name`をそのまま使う */
export const userLabel = sql<string>`${users.displayName}`;

/**
 * 画面に出すユーザーの名前（行から）。
 *
 * @param row `displayName`を持つ行
 * @returns 画面に出す名前
 */
export const userLabelOf = (row: { displayName: string }): string => row.displayName;
