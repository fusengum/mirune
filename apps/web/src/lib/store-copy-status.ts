/**
 * 「処理の状況」の「DR（放送画質）を残す処理」の区画と、「全録の状態」の局ごとの数。
 *
 * 対象は、DR（放送画質）のまま残す番組（DRの行の`convert_skip_reason = 'dr_store'`）のうち、残していない番組
 * （`keeps`の行がない。残した番組は「残した番組のDR」の区画に出る）。状態は`program_media.store_copy`
 * （`pending`／`copying`／`failed`／`missed`。空は待ちと同じ）と、行の状態（`copied`はコピー済み）から数える。
 * 処理中の進み具合は、coordinatorがコピーのジョブの進みを`jobs.metrics`に写したもの（`{ progress: { percent } }`）。
 *
 * @see docs/design/dr-store.md §16.2
 * @module
 */
import { type SQL, and, desc, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import { type Database, channels, jobs, keeps, programMedia, programs } from '@mirune/shared/db';
import { readProgress } from './convert-status';

import {
  EMPTY_STORE_COPY_STATUS,
  STORE_COPY_ACTIVE_LIMIT,
  STORE_COPY_FAILED_DAYS,
  STORE_COPY_FAILED_LIMIT,
  type StoreCopyActive,
  type StoreCopyFailure,
  type StoreCopyProgram,
  type StoreCopyStatus,
} from './store-copy-status-wire';

export {
  EMPTY_STORE_COPY_STATUS,
  type StoreCopyActive,
  type StoreCopyFailure,
  type StoreCopyProgram,
  type StoreCopyStatus,
};

/** DRの行が、まだ全録の記録にある（コピーできる）状態 */
const COPYABLE = ['available', 'detached'] as const;

/**
 * DR（放送画質）のまま残す番組で、残していない番組のDRの行の条件。`program_media`と、`keeps`の左結合を前提にする
 *
 * @returns where句の条件
 */
function storeTarget(): SQL {
  return (
    and(
      eq(programMedia.kind, 'broadcast'),
      eq(programMedia.convertSkipReason, 'dr_store'),
      isNull(programMedia.deletedAt),
      isNull(keeps.programId),
    ) ?? sql`false`
  );
}

/**
 * 待っている（コピーできる状態で、状態が空か待ち）
 *
 * @returns where句の条件
 */
const pendingCondition = (): SQL =>
  and(
    inArray(programMedia.status, COPYABLE),
    or(isNull(programMedia.storeCopy), eq(programMedia.storeCopy, 'pending')),
  ) ?? sql`false`;

/**
 * 処理中（コピー済みの行には印が残らないが、念のため除く）
 *
 * @returns where句の条件
 */
const activeCondition = (): SQL =>
  and(eq(programMedia.storeCopy, 'copying'), sql`${programMedia.status} <> 'copied'`) ?? sql`false`;

/**
 * やり直せる失敗（失敗で、DRがまだ全録の記録にある）
 *
 * @returns where句の条件
 */
const retryableCondition = (): SQL =>
  and(eq(programMedia.storeCopy, 'failed'), inArray(programMedia.status, COPYABLE)) ?? sql`false`;

/**
 * 「DR（放送画質）を残す処理」の区画の内容を読む
 *
 * @param db DBの接続
 * @param now いまの時刻（残せなかった番組の期間に使う）
 * @returns 処理中・待ち・残せなかった番組
 */
export async function loadStoreCopyStatus(
  db: Database,
  now: Date = new Date(),
): Promise<StoreCopyStatus> {
  const since = new Date(now.getTime() - STORE_COPY_FAILED_DAYS * 86_400_000);
  const failedCondition = and(
    inArray(programMedia.storeCopy, ['failed', 'missed']),
    gte(programMedia.recordedFrom, since),
  );
  const columns = {
    mediaId: programMedia.id,
    programId: programs.id,
    programName: programs.name,
    channelName: channels.name,
    startAt: programs.startAt,
    durationMs: programs.durationMs,
  };
  const base = () =>
    db
      .select({
        ...columns,
        storeCopy: programMedia.storeCopy,
        status: programMedia.status,
      })
      .from(programMedia)
      .innerJoin(programs, eq(programs.id, programMedia.programId))
      .innerJoin(channels, eq(channels.id, programs.channelId))
      .leftJoin(keeps, eq(keeps.programId, programMedia.programId));

  const [counts, activeRows, failureRows] = await Promise.all([
    db
      .select({
        active: sql<number>`count(*) filter (where ${activeCondition()})::int`,
        pending: sql<number>`count(*) filter (where ${pendingCondition()})::int`,
        failed: sql<number>`count(*) filter (where ${failedCondition})::int`,
      })
      .from(programMedia)
      .leftJoin(keeps, eq(keeps.programId, programMedia.programId))
      .where(storeTarget()),
    base()
      .where(and(storeTarget(), activeCondition()))
      .orderBy(programs.startAt, programMedia.id)
      .limit(STORE_COPY_ACTIVE_LIMIT),
    base()
      .where(and(storeTarget(), failedCondition))
      .orderBy(desc(programs.startAt), desc(programMedia.id))
      .limit(STORE_COPY_FAILED_LIMIT),
  ]);

  const percents = await loadCopyPercents(
    db,
    activeRows.map((row) => row.mediaId),
  );
  const pick = (row: (typeof activeRows)[number]): StoreCopyProgram => ({
    mediaId: row.mediaId,
    programId: row.programId,
    programName: row.programName,
    channelName: row.channelName,
    startAt: row.startAt,
    durationMs: row.durationMs,
  });
  return {
    active: activeRows.map((row) => ({ ...pick(row), percent: percents.get(row.mediaId) ?? null })),
    activeCount: counts[0]?.active ?? 0,
    pendingCount: counts[0]?.pending ?? 0,
    failures: failureRows.map((row) => ({
      ...pick(row),
      retryable: row.storeCopy === 'failed' && (COPYABLE as readonly string[]).includes(row.status),
    })),
    failedCount: counts[0]?.failed ?? 0,
  };
}

/**
 * コピーのジョブの進み具合を読む（いちばん新しい、動いているジョブ）
 *
 * @param db DBの接続
 * @param mediaIds DRの行のID
 * @returns DRの行のIDごとの進み具合（0〜100）。届いていなければ入らない
 */
async function loadCopyPercents(db: Database, mediaIds: number[]): Promise<Map<number, number>> {
  if (mediaIds.length === 0) return new Map();
  const rows = await db
    .select({ mediaId: jobs.mediaId, metrics: jobs.metrics })
    .from(jobs)
    .where(
      and(
        inArray(jobs.mediaId, mediaIds),
        eq(jobs.kind, 'keep_copy'),
        inArray(jobs.state, ['queued', 'active']),
      ),
    )
    .orderBy(desc(jobs.createdAt), desc(jobs.id));
  const result = new Map<number, number>();
  for (const row of rows) {
    if (row.mediaId === null || result.has(row.mediaId)) continue;
    const percent = readProgress(row.metrics)?.percent;
    if (typeof percent === 'number') result.set(row.mediaId, percent);
  }
  return result;
}

/** 局ごとの「DR（放送画質）を残す処理」の数（「全録の状態」の列） */
export interface ChannelStoreCopyCounts {
  /** 処理中 */
  copying: number;
  /** 待っている */
  pending: number;
  /** やり直せる失敗 */
  failed: number;
}

/**
 * 局ごとの「DR（放送画質）を残す処理」の数を読む
 *
 * @param db DBの接続
 * @returns 局のIDごとの数。対象の番組がない局は入らない
 */
export async function loadChannelStoreCopyCounts(
  db: Database,
): Promise<Map<number, ChannelStoreCopyCounts>> {
  const rows = await db
    .select({
      channelId: programs.channelId,
      copying: sql<number>`count(*) filter (where ${activeCondition()})::int`,
      pending: sql<number>`count(*) filter (where ${pendingCondition()})::int`,
      failed: sql<number>`count(*) filter (where ${retryableCondition()})::int`,
    })
    .from(programMedia)
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .leftJoin(keeps, eq(keeps.programId, programMedia.programId))
    .where(and(storeTarget(), or(activeCondition(), pendingCondition(), retryableCondition())))
    .groupBy(programs.channelId);
  return new Map(
    rows.map((row) => [
      row.channelId,
      { copying: row.copying, pending: row.pending, failed: row.failed },
    ]),
  );
}

/** {@link retryStoreCopy}の結果 */
export type RetryStoreCopyResult =
  /** 待ちに戻した。coordinatorが次の突き合わせで積み直す */
  | { status: 'requeued'; programId: number }
  | { status: 'not_found' }
  /** 失敗の状態ではない（待ち・処理中・コピー済み・上書き済みなど） */
  | { status: 'not_failed' }
  /** DR（放送画質）がすでに上書きされている */
  | { status: 'gone' };

/**
 * 残せなかった（失敗した）DRのまま残す番組を、待ちに戻す。行をFOR UPDATEで押さえる
 *
 * @param db DBの接続
 * @param mediaId DRの行のID
 * @returns 戻した結果
 */
export async function retryStoreCopy(db: Database, mediaId: number): Promise<RetryStoreCopyResult> {
  return db.transaction(async (tx): Promise<RetryStoreCopyResult> => {
    const [row] = await tx
      .select({
        programId: programMedia.programId,
        status: programMedia.status,
        storeCopy: programMedia.storeCopy,
      })
      .from(programMedia)
      .where(
        and(
          eq(programMedia.id, mediaId),
          eq(programMedia.kind, 'broadcast'),
          eq(programMedia.convertSkipReason, 'dr_store'),
          isNull(programMedia.deletedAt),
        ),
      )
      .for('update');
    if (row === undefined) return { status: 'not_found' };
    if (row.storeCopy === 'missed') return { status: 'gone' };
    if (row.storeCopy !== 'failed') return { status: 'not_failed' };
    if (!(COPYABLE as readonly string[]).includes(row.status)) return { status: 'gone' };
    await tx.update(programMedia).set({ storeCopy: 'pending' }).where(eq(programMedia.id, mediaId));
    return { status: 'requeued', programId: row.programId };
  });
}
