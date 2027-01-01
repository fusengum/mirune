/**
 * 初期値（設定と組み込みの変換プロファイル）をDBに入れる。
 *
 * @module
 */
import { eq, sql } from 'drizzle-orm';
import { builtinEncodeProfiles, defaultSettings } from '../domain';
import type { Database } from './client';
import type { Queryable } from './keep-copy';
import { encodeProfiles, settings } from './schema';

/**
 * 初期値を入れる。何度流しても利用者の編集を上書きしない。
 *
 * settingsは無いキーだけ入れ、プロファイルは組み込みが1件もないときだけ入れる。
 *
 * @param db 入れる先のDB
 * @returns 入れたsettingsとプロファイルの件数
 */
export async function seed(db: Database): Promise<{ settings: number; profiles: number }> {
  return db.transaction(seedInto);
}

/**
 * {@link seed}の本体。呼び出し側のトランザクションの中で入れたいとき（初期化のTRUNCATEと同じトランザクション）に使う。
 *
 * @param tx 呼び出し側のトランザクション
 * @returns 入れたsettingsとプロファイルの件数
 */
export async function seedInto(tx: Queryable): Promise<{ settings: number; profiles: number }> {
  const insertedSettings = await tx
    .insert(settings)
    .values(
      defaultSettings().map(({ key, value }) => ({
        key,
        // JSのnullはSQLのNULLになるので、JSONのnullは明示して渡す
        value: value === null ? sql`'null'::jsonb` : value,
      })),
    )
    .onConflictDoNothing({ target: settings.key })
    .returning({ key: settings.key });

  const builtin = await tx
    .select({ id: encodeProfiles.id })
    .from(encodeProfiles)
    .where(eq(encodeProfiles.isBuiltin, true))
    .limit(1);
  let profiles = 0;
  if (builtin.length === 0) {
    const inserted = await tx
      .insert(encodeProfiles)
      .values(builtinEncodeProfiles.map((profile) => ({ ...profile, isBuiltin: true })))
      .returning({ id: encodeProfiles.id });
    profiles = inserted.length;
  }
  return { settings: insertedSettings.length, profiles };
}
