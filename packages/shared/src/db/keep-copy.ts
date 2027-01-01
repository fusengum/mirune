/**
 * 残した番組の放送画質のコピー（keeps.broadcast_copy）の状態と、残す・残すのをやめる書き込み。
 *
 * web（残す）とworker（自動で残す、突き合わせ、コピー）が同じ決め方で状態を持つ。
 * 状態の決め方そのものは`domain/keep-copy.ts`（副作用なし）にある。
 *
 * @see docs/design/retention.md §6
 * @see docs/design/users.md §6
 * @module
 */
import { type SQL, and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { type KeepCopyState, decideKeepCopyState } from '../domain/keep-copy';
import type { Database } from './client';
import { keepOwners, keeps, programMedia } from './schema';

/** DB、またはトランザクションの中 */
export type Queryable = Database | Parameters<Parameters<Database['transaction']>[0]>[0];

/**
 * 番組の放送画質の実体の状態（削除されていないもの）を返す。
 *
 * @param db 問い合わせ先のDB
 * @param programId 番組のid
 * @returns 実体ごとの状態
 */
async function broadcastStatusesOf(
  db: Queryable,
  programId: number,
): Promise<{ status: string }[]> {
  return db
    .select({ status: programMedia.status })
    .from(programMedia)
    .where(
      and(
        eq(programMedia.programId, programId),
        eq(programMedia.kind, 'broadcast'),
        isNull(programMedia.deletedAt),
      ),
    );
}

/**
 * 残す。`userId`の持ち主の行（NULLは共通）を足す。`keeps`の行がなければ作り、残した番組は既定で放送画質も残すので、
 * 放送画質のコピーの状態を決めて入れる（放送画質がすでに上書きされていればmissed）。すでにほかの人が残していれば、
 * 持ち主の行だけを足す（コピーの状態は1つのまま）。
 *
 * 行のロックは`on conflict do update`で、持ち主の行を足し終わるまで押さえるので、同時に最後の持ち主が外れて`keeps`が消えても、
 * 足した行が宙に浮かない。
 *
 * @param db 書き込み先のDB
 * @param input 残す番組と、持ち主のユーザーのid（nullは共通）
 * @returns `created`は`keeps`の行を作ったか、`ownerAdded`は持ち主の行を足したか、`broadcastCopy`は決めたコピーの状態
 */
export async function insertKeep(
  db: Queryable,
  input: { programId: number; userId: number | null },
): Promise<{ created: boolean; ownerAdded: boolean; broadcastCopy: KeepCopyState }> {
  const broadcastCopy = decideKeepCopyState(await broadcastStatusesOf(db, input.programId));
  // 行のロックを、持ち主の行を足し終わるまで持つ（トランザクションの中で。すでに中なら入れ子）
  return db.transaction(async (tx) => {
    const [keep] = await tx
      .insert(keeps)
      .values({ programId: input.programId, keepBroadcast: true, broadcastCopy })
      .onConflictDoUpdate({ target: keeps.programId, set: { programId: sql`excluded.program_id` } })
      .returning({ created: sql<boolean>`(xmax = 0)` });
    const owner = await tx
      .insert(keepOwners)
      .values({ programId: input.programId, userId: input.userId })
      .onConflictDoNothing()
      .returning({ id: keepOwners.id });
    return { created: keep?.created === true, ownerAdded: owner.length > 0, broadcastCopy };
  });
}

/**
 * 残すのをやめる。`userId`（NULLは共通）の持ち主の行を消し、持ち主が1つもなくなったら`keeps`の行も消す
 * （自動削除の対象に戻る）。同じトランザクションで行う。
 *
 * @param db 書き込み先のDB
 * @param input 残すのをやめる番組と、持ち主のユーザーのid（nullは共通）
 * @returns `owned`は持ち主の行があったか、`released`は`keeps`の行を消したか
 */
export async function removeKeepOwner(
  db: Database,
  input: { programId: number; userId: number | null },
): Promise<{ owned: boolean; released: boolean }> {
  return db.transaction(async (tx) => {
    // 足す側と同じ行を先に押さえる
    const [keep] = await tx
      .select({ programId: keeps.programId })
      .from(keeps)
      .where(eq(keeps.programId, input.programId))
      .for('update');
    if (keep === undefined) return { owned: false, released: false };
    const removed = await tx
      .delete(keepOwners)
      .where(
        and(
          eq(keepOwners.programId, input.programId),
          input.userId === null ? isNull(keepOwners.userId) : eq(keepOwners.userId, input.userId),
        ),
      )
      .returning({ id: keepOwners.id });
    const [rest] = await tx
      .select({ id: keepOwners.id })
      .from(keepOwners)
      .where(eq(keepOwners.programId, input.programId))
      .limit(1);
    if (rest !== undefined) return { owned: removed.length > 0, released: false };
    await tx.delete(keeps).where(eq(keeps.programId, input.programId));
    return { owned: removed.length > 0, released: true };
  });
}

/**
 * 放送画質の実体の状態が変わったあとに、残した番組のコピーの状態を決め直す。残していない番組、
 * 放送画質を残さない番組（keep_broadcast = false）は何もしない。
 *
 * @param db 書き込み先のDB
 * @param programId 番組のid
 * @returns 状態が変わったときだけ、変わる前と後の状態。変わらなかったときはnull
 */
export async function refreshKeepCopyState(
  db: Queryable,
  programId: number,
): Promise<{ before: KeepCopyState | null; after: KeepCopyState } | null> {
  const [keep] = await db
    .select({ keepBroadcast: keeps.keepBroadcast, broadcastCopy: keeps.broadcastCopy })
    .from(keeps)
    .where(eq(keeps.programId, programId))
    .for('update');
  if (keep?.keepBroadcast !== true) return null;
  const after = decideKeepCopyState(await broadcastStatusesOf(db, programId), keep.broadcastCopy);
  if (after === keep.broadcastCopy) return null;
  await db
    .update(keeps)
    .set({ broadcastCopy: after, ...(after === 'copying' ? {} : { broadcastCopyPercent: null }) })
    .where(eq(keeps.programId, programId));
  return { before: keep.broadcastCopy, after };
}

/**
 * 複数の番組をまとめて決め直す。
 *
 * @param db 書き込み先のDB
 * @param programIds 番組のid（重複は1つにまとめる）
 * @returns 状態が変わった番組と、変わる前と後の状態
 */
export async function refreshKeepCopyStates(
  db: Queryable,
  programIds: readonly number[],
): Promise<{ programId: number; before: KeepCopyState | null; after: KeepCopyState }[]> {
  const changed: { programId: number; before: KeepCopyState | null; after: KeepCopyState }[] = [];
  for (const programId of new Set(programIds)) {
    const result = await refreshKeepCopyState(db, programId);
    if (result !== null) changed.push({ programId, ...result });
  }
  return changed;
}

/** 残している番組の放送画質の容量の内訳。大きさの単位はバイト */
export interface KeptBroadcastUsage {
  /** コピー済みで、残している番組の放送画質 */
  kept: { programs: number; files: number; bytes: number };
  /**
   * コピー済みだが、残していない番組の放送画質（保持期間・空き容量のルールで削除される）。残すのをやめた番組と、
   * DR（放送画質）のまま残す設定でコピーした番組（docs/design/dr-store.md §3の「容量の表示」）
   */
  released: { programs: number; files: number; bytes: number };
  /** 待ち（始める前）と進行中の番組。bytesは元の大きさ（これからコピーする量の見込み） */
  pending: { programs: number; bytes: number };
  /** そのうち進行中の番組 */
  copying: { programs: number };
  /** 残した時点で上書き済みで、放送画質を残せなかった番組 */
  missed: { programs: number };
  /** コピーに失敗した番組 */
  failed: { programs: number };
}

/**
 * 残している番組の放送画質の合計の容量を返す。画面の「全録の状態」と管理コマンドが使う。
 *
 * @param db 問い合わせ先のDB
 * @returns コピーの状態ごとの番組数と容量
 */
export async function keptBroadcastUsage(db: Database): Promise<KeptBroadcastUsage> {
  const copies = await db
    .select({
      kept: sql<boolean>`${keeps.programId} is not null`,
      programs: sql<number>`count(distinct ${programMedia.programId})::int`,
      files: sql<number>`count(*)::int`,
      bytes: sql<string>`coalesce(sum(${programMedia.sizeBytes}), 0)::text`,
    })
    .from(programMedia)
    .leftJoin(keeps, eq(keeps.programId, programMedia.programId))
    .where(
      and(
        eq(programMedia.kind, 'broadcast'),
        eq(programMedia.status, 'copied'),
        isNull(programMedia.deletedAt),
      ),
    )
    .groupBy(sql`${keeps.programId} is not null`);
  const keptRow = copies.find((row) => row.kept);
  const releasedRow = copies.find((row) => !row.kept);

  const states = await db
    .select({
      state: keeps.broadcastCopy,
      programs: sql<number>`count(*)::int`,
    })
    .from(keeps)
    .groupBy(keeps.broadcastCopy);
  const programsIn = (state: KeepCopyState) =>
    states.find((row) => row.state === state)?.programs ?? 0;

  const [pendingBytes] = await db
    .select({ bytes: sql<string>`coalesce(sum(${programMedia.sizeBytes}), 0)::text` })
    .from(programMedia)
    .innerJoin(keeps, eq(keeps.programId, programMedia.programId))
    .where(
      and(
        eq(programMedia.kind, 'broadcast'),
        sql`${programMedia.status} in ('recording', 'available', 'detached')`,
        isNull(programMedia.deletedAt),
        inArray(keeps.broadcastCopy, ['pending', 'copying']),
      ),
    );

  return {
    kept: {
      programs: keptRow?.programs ?? 0,
      files: keptRow?.files ?? 0,
      bytes: Number(keptRow?.bytes ?? 0),
    },
    released: {
      programs: releasedRow?.programs ?? 0,
      files: releasedRow?.files ?? 0,
      bytes: Number(releasedRow?.bytes ?? 0),
    },
    pending: {
      programs: programsIn('pending') + programsIn('copying'),
      bytes: Number(pendingBytes?.bytes ?? 0),
    },
    copying: { programs: programsIn('copying') },
    missed: { programs: programsIn('missed') },
    failed: { programs: programsIn('failed') },
  };
}

/**
 * 受信の状態（乱れ・スクランブル）を数えた行の条件。変換済みの番組は変換の検査が数えた変換済みの行、
 * DR（放送画質）のまま残す番組は、コピーのときに数えたコピー済みのDRの行（変換済みの行がないので、同じ番組を2回数えない）。
 *
 * @returns `program_media`に掛けるSQLの条件
 * @see docs/design/dr-store.md §3
 */
export function signalSourceCondition(): SQL {
  return (
    or(
      and(eq(programMedia.kind, 'converted'), eq(programMedia.status, 'ready')),
      and(
        eq(programMedia.kind, 'broadcast'),
        eq(programMedia.status, 'copied'),
        eq(programMedia.convertSkipReason, 'dr_store'),
      ),
    ) ?? sql`false`
  );
}
