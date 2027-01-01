/**
 * ユーザーの行（DBの`users`）の読み書き。今の要求のユーザーの型と、再生の設定（既定の解像度、互換性を優先する）。
 *
 * @see docs/design/users.md
 * @module
 */
import { eq } from 'drizzle-orm';
import { type Database, type User, userLabelOf, users } from '@mirune/shared/db';
import { DEFAULT_RESOLUTION, type Resolution } from '@mirune/shared/domain';

/** 今の要求のユーザー（docs/design/users.md §5）。人ごとの記録は、この番号の行に結ぶ */
export interface CurrentUser {
  id: number;
  /** 画面に出す名前 */
  displayName: string;
  /** 管理者（このMirune共通の設定とユーザーの管理ができる。docs/design/users.md §20） */
  isAdmin: boolean;
  /** PINを設定しているか */
  hasPin: boolean;
}

/**
 * ユーザーの行から{@link CurrentUser}を作る
 *
 * @param row `users`の行
 * @returns 画面とAPIに渡す形のユーザー
 */
export const toCurrentUser = (row: User): CurrentUser => ({
  id: row.id,
  displayName: userLabelOf(row),
  isAdmin: row.role === 'admin',
  hasPin: row.pinHash !== null,
});

/**
 * 利用者の既定の解像度（再生の最初の解像度）。行がなければ元の解像度
 *
 * @param db DB
 * @param userId ユーザーのID
 * @returns 既定の解像度
 */
export async function getDefaultResolution(db: Database, userId: number): Promise<Resolution> {
  const [row] = await db
    .select({ value: users.defaultResolution })
    .from(users)
    .where(eq(users.id, userId));
  return row?.value ?? DEFAULT_RESOLUTION;
}

/**
 * 既定の解像度を書き直す。元の映像より高い値も保存できる（再生のたびに、元の映像に合わせて丸める）
 *
 * @param db DB
 * @param userId ユーザーのID
 * @param resolution 保存する解像度
 */
export async function setDefaultResolution(
  db: Database,
  userId: number,
  resolution: Resolution,
): Promise<void> {
  await db.update(users).set({ defaultResolution: resolution }).where(eq(users.id, userId));
}

/**
 * 利用者の「互換性を優先する」。行がなければオフ
 *
 * @param db DB
 * @param userId ユーザーのID
 * @returns オンなら`true`
 */
export async function getPreferCompatibility(db: Database, userId: number): Promise<boolean> {
  const [row] = await db
    .select({ value: users.preferCompatibility })
    .from(users)
    .where(eq(users.id, userId));
  return row?.value ?? false;
}

/**
 * 「互換性を優先する」を書き直す（再生は、次に始めるときからH.264になる）
 *
 * @param db DB
 * @param userId ユーザーのID
 * @param value オンなら`true`
 */
export async function setPreferCompatibility(
  db: Database,
  userId: number,
  value: boolean,
): Promise<void> {
  await db.update(users).set({ preferCompatibility: value }).where(eq(users.id, userId));
}

/**
 * 再生の設定（既定の解像度、互換性を優先する）。設定の「再生」の画面が使う
 *
 * @param db DB
 * @param userId ユーザーのID
 * @returns 再生の設定
 * @throws ユーザーの行がないとき
 */
export async function getMySettings(
  db: Database,
  userId: number,
): Promise<{ defaultResolution: Resolution; preferCompatibility: boolean }> {
  const [row] = await db
    .select({
      defaultResolution: users.defaultResolution,
      preferCompatibility: users.preferCompatibility,
    })
    .from(users)
    .where(eq(users.id, userId));
  if (row === undefined) throw new Error('利用者がいない');
  return { defaultResolution: row.defaultResolution, preferCompatibility: row.preferCompatibility };
}
