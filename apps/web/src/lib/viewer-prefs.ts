/**
 * ユーザーごとの表示の設定（どの端末でも同じ）の読み書き。字幕を出すか、データ放送を自動で表示するか、番組表の局の範囲と列の幅。
 * DBの`users`を読み書きする。
 *
 * @module
 */
import { eq } from 'drizzle-orm';
import { type Database, users } from '@mirune/shared/db';
import type { GuideScope, GuideWidth } from './guide-scope';

/**
 * 字幕を出すか
 *
 * @param db DB
 * @param userId ユーザーのID
 * @returns 出すなら`true`。行がなければ`false`
 */
export async function getCaptionsOn(db: Database, userId: number): Promise<boolean> {
  const [row] = await db
    .select({ value: users.captionsOn })
    .from(users)
    .where(eq(users.id, userId));
  return row?.value ?? false;
}

/**
 * 字幕を出すかを保存する
 *
 * @param db DB
 * @param userId ユーザーのID
 * @param value 出すなら`true`
 */
export async function setCaptionsOn(db: Database, userId: number, value: boolean): Promise<void> {
  await db.update(users).set({ captionsOn: value }).where(eq(users.id, userId));
}

/**
 * データ放送を自動で表示するか
 *
 * @param db DB
 * @param userId ユーザーのID
 * @returns 表示するなら`true`。行がなければ`false`
 */
export async function getAutoOpenDataBroadcast(db: Database, userId: number): Promise<boolean> {
  const [row] = await db
    .select({ value: users.autoOpenDataBroadcast })
    .from(users)
    .where(eq(users.id, userId));
  return row?.value ?? false;
}

/**
 * データ放送を自動で表示するかを保存する
 *
 * @param db DB
 * @param userId ユーザーのID
 * @param value 表示するなら`true`
 */
export async function setAutoOpenDataBroadcast(
  db: Database,
  userId: number,
  value: boolean,
): Promise<void> {
  await db.update(users).set({ autoOpenDataBroadcast: value }).where(eq(users.id, userId));
}

/**
 * 番組表の局の範囲と列の幅
 *
 * @param db DB
 * @param userId ユーザーのID
 * @returns 範囲と幅。行がなければ全録の局・通常の幅
 */
export async function getGuideView(
  db: Database,
  userId: number,
): Promise<{ scope: GuideScope; width: GuideWidth }> {
  const [row] = await db
    .select({ scope: users.guideScope, width: users.guideWidth })
    .from(users)
    .where(eq(users.id, userId));
  return row ?? { scope: 'timeshift', width: 'normal' };
}

/**
 * 番組表の局の範囲と列の幅を保存する。渡した項目だけ変える
 *
 * @param db DB
 * @param userId ユーザーのID
 * @param view 変える項目
 */
export async function setGuideView(
  db: Database,
  userId: number,
  view: { scope?: GuideScope | undefined; width?: GuideWidth | undefined },
): Promise<void> {
  const set = {
    ...(view.scope === undefined ? {} : { guideScope: view.scope }),
    ...(view.width === undefined ? {} : { guideWidth: view.width }),
  };
  if (Object.keys(set).length === 0) return;
  await db.update(users).set(set).where(eq(users.id, userId));
}
