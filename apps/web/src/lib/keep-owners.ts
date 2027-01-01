/**
 * 番組ごとの持ち主（`keep_owners`）を読む。
 *
 * @see docs/design/users.md §6
 * @module
 */

import { asc, eq, inArray } from 'drizzle-orm';
import { type Database, keepOwners, users } from '@mirune/shared/db';
import { type KeepOwnership, NO_KEEP_OWNERSHIP } from './keep-ownership';

/**
 * 番組ごとの持ち主を読む。
 *
 * @param db DBの接続
 * @param programIds 読む番組のID（空なら空のMapを返す）
 * @param userId 今のユーザーのID。null（ユーザーが決まっていない）なら、共通と「ほかの人」だけが分かる
 * @returns 番組のIDごとの持ち主。持ち主のいない番組は含まれない
 */
export async function loadKeepOwnership(
  db: Database,
  programIds: readonly number[],
  userId: number | null,
): Promise<Map<number, KeepOwnership>> {
  const out = new Map<number, KeepOwnership>();
  if (programIds.length === 0) return out;
  const rows = await db
    .select({ programId: keepOwners.programId, userId: keepOwners.userId, name: users.displayName })
    .from(keepOwners)
    .leftJoin(users, eq(users.id, keepOwners.userId))
    .where(inArray(keepOwners.programId, [...programIds]))
    .orderBy(asc(keepOwners.createdAt), asc(keepOwners.id));
  for (const row of rows) {
    const entry = out.get(row.programId) ?? { ...NO_KEEP_OWNERSHIP, keptOthers: [] };
    if (row.userId === null) entry.keptCommon = true;
    else if (row.userId === userId) entry.keptMine = true;
    else if (row.name !== null) entry.keptOthers.push(row.name);
    out.set(row.programId, entry);
  }
  return out;
}

/**
 * Mapから番組の持ち主を取り出す。なければ誰も残していない状態を返す。
 *
 * @param map {@link loadKeepOwnership}の結果
 * @param id 番組のID
 * @returns 番組の持ち主
 */
export const ownershipOf = (map: ReadonlyMap<number, KeepOwnership>, id: number): KeepOwnership =>
  map.get(id) ?? NO_KEEP_OWNERSHIP;

/**
 * 番組の持ち主だけを読む（1本）。残している状態の応答に使う。
 *
 * @param db DBの接続
 * @param programId 番組のID
 * @param userId 今のユーザーのID（nullは{@link loadKeepOwnership}と同じ）
 * @returns 番組の持ち主
 */
export async function loadKeepOwnershipOf(
  db: Database,
  programId: number,
  userId: number | null,
): Promise<KeepOwnership> {
  return ownershipOf(await loadKeepOwnership(db, [programId], userId), programId);
}
