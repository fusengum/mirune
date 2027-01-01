/**
 * 「スキ」（人ごと）の書き込みと読み出し。
 *
 * 番組1本に付け、外したら行にremoved_atを入れて残す。おすすめの材料としての読み方は`./recommend`の`loadResponses`。
 *
 * @see docs/design/recommendations.md §13
 * @module
 */
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import type { Database } from './client';
import { programLikes, programs } from './schema';

/**
 * スキを付ける。すでに付けていれば何も変えない。
 *
 * @param db 書き込み先のDB
 * @param userId スキを付けるユーザーのid
 * @param programId 番組のid
 * @returns 番組があればtrue、なければfalse
 */
export async function likeProgram(
  db: Database,
  userId: number,
  programId: number,
): Promise<boolean> {
  const [program] = await db
    .select({ id: programs.id })
    .from(programs)
    .where(eq(programs.id, programId));
  if (program === undefined) return false;
  // 有効な行は部分一意の索引で1つ（同時に押しても2行にならない）
  await db.insert(programLikes).values({ userId, programId }).onConflictDoNothing();
  return true;
}

/**
 * スキを外す（行は残し、外した時刻を入れる）。付けていなくても何もしない。
 *
 * @param db 書き込み先のDB
 * @param userId スキを外すユーザーのid
 * @param programId 番組のid
 * @param now 外した時刻。省略時は現在
 */
export async function unlikeProgram(
  db: Database,
  userId: number,
  programId: number,
  now: Date = new Date(),
): Promise<void> {
  await db
    .update(programLikes)
    .set({ removedAt: now })
    .where(
      and(
        eq(programLikes.userId, userId),
        eq(programLikes.programId, programId),
        isNull(programLikes.removedAt),
      ),
    );
}

/**
 * スキした番組を、新しく付けた順に返す。
 *
 * @param db 問い合わせ先のDB
 * @param userId ユーザーのid
 * @param programIds 渡すと、その中で付けている番組のみに絞る
 * @returns スキした番組のidの配列
 */
export async function listLikedProgramIds(
  db: Database,
  userId: number,
  programIds?: readonly number[],
): Promise<number[]> {
  if (programIds?.length === 0) return [];
  const rows = await db
    .select({ programId: programLikes.programId })
    .from(programLikes)
    .where(
      and(
        eq(programLikes.userId, userId),
        isNull(programLikes.removedAt),
        programIds === undefined ? undefined : inArray(programLikes.programId, [...programIds]),
      ),
    )
    .orderBy(desc(programLikes.createdAt), desc(programLikes.id));
  return rows.map((r) => r.programId);
}
