/**
 * イマーシブのホームの「ジャンルから選択する」に出すジャンルの、ユーザーごとの設定。`users.home_genres`に持つ。
 *
 * nullは自動（録画の多い順。`pickGenreGroups`）。配列は、出す大分類を並べる順に持つ。
 *
 * @see docs/design/immersive-mode.md §15
 * @module
 */
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { type Database, users } from '@mirune/shared/db';
import { CM_GENRE_CHOICES, genreMajorName, isCmGenreChoice } from '@mirune/shared/domain';

/** 画面に並べる大分類（CM解析するジャンルと同じ、選べる大分類） */
export interface HomeGenreChoice {
  /** ARIBのジャンルの大分類の番号 */
  lv1: number;
  name: string;
}

/**
 * 選べる大分類を、番号の順に作る
 *
 * @returns 選択肢
 */
export const homeGenreChoices = (): HomeGenreChoice[] =>
  CM_GENRE_CHOICES.map((lv1) => ({ lv1, name: genreMajorName(lv1) ?? `ジャンル${lv1}` }));

/** 保存の入力。nullは自動。選べない番号・重なる番号・空の配列は断る（黙って捨てない） */
export const homeGenresSaveSchema = z
  .object({
    genres: z
      .array(z.number().int().refine(isCmGenreChoice, '選択できないジャンルです'))
      .min(1)
      .max(CM_GENRE_CHOICES.length)
      .refine((list) => new Set(list).size === list.length, '同じジャンルが重なっています')
      .nullable(),
  })
  .strict();

/**
 * 保存してある値を、使える形にする。選べない番号と重なりは除き、何も残らなければ自動
 *
 * @param value `users.home_genres`の値
 * @returns 出す大分類（並べる順）。nullは自動
 */
export function normalizeHomeGenres(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<number>();
  for (const item of value) {
    if (typeof item === 'number' && isCmGenreChoice(item)) seen.add(item);
  }
  return seen.size === 0 ? null : [...seen];
}

/**
 * ユーザーの設定を読む
 *
 * @param db DBの接続
 * @param userId ユーザーの番号
 * @returns 出す大分類（並べる順）。nullは自動（行がないときも）
 */
export async function getHomeGenres(db: Database, userId: number): Promise<number[] | null> {
  const [row] = await db
    .select({ value: users.homeGenres })
    .from(users)
    .where(eq(users.id, userId));
  return normalizeHomeGenres(row?.value ?? null);
}

/**
 * ユーザーの設定を保存する
 *
 * @param db DBの接続
 * @param userId ユーザーの番号
 * @param genres 出す大分類（並べる順）。nullは自動
 * @returns 保存したあとの設定
 */
export async function setHomeGenres(
  db: Database,
  userId: number,
  genres: readonly number[] | null,
): Promise<number[] | null> {
  await db
    .update(users)
    .set({ homeGenres: genres === null ? null : [...genres] })
    .where(eq(users.id, userId));
  return getHomeGenres(db, userId);
}
