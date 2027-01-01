/**
 * おすすめの個人設定。人ごと。行がなければ既定（オン）。DBのusersを読み書きする。
 *
 * @see docs/design/recommendations.md §14.3
 * @module
 */
import { eq } from 'drizzle-orm';
import { type Database, computeRecommendations, users } from '@mirune/shared/db';

/** おすすめの個人設定 */
export interface RecommendSettings {
  /** 毎日のニュースと通販の番組を、おすすめと「よく視聴するシリーズ」に表示しない */
  hideRoutine: boolean;
}

/**
 * おすすめの個人設定を読む
 *
 * @param db DB
 * @param userId 利用者のID
 * @returns 個人設定（行がなければ既定）
 */
export async function getRecommendSettings(
  db: Database,
  userId: number,
): Promise<RecommendSettings> {
  const [row] = await db
    .select({ hideRoutine: users.hideRoutinePrograms })
    .from(users)
    .where(eq(users.id, userId));
  return { hideRoutine: row?.hideRoutine ?? true };
}

/**
 * 切り替えて、その人のおすすめの結果をその場で作り直す（スキと同じ。押した直後の画面と次に開いたときの両方に効くように）
 *
 * @param db DB
 * @param userId 利用者のID
 * @param settings 新しい個人設定
 * @param now いまの時刻
 * @returns 保存した個人設定
 */
export async function setRecommendSettings(
  db: Database,
  userId: number,
  settings: RecommendSettings,
  now: Date = new Date(),
): Promise<RecommendSettings> {
  await db
    .update(users)
    .set({ hideRoutinePrograms: settings.hideRoutine })
    .where(eq(users.id, userId));
  await computeRecommendations(db, userId, now);
  return getRecommendSettings(db, userId);
}
