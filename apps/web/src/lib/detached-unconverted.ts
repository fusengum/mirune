/**
 * 全録から外す前の確認に出す「まだ変換していない番組の数」。
 *
 * 外した局のDR（放送画質）も期限まで変換するが、外す前にどれだけ残っているかを知らせる。
 * 数えるのは、その局の放送画質（録画中・残っている）のうち、変換の対象（変換しないと決めていない）で、
 * 同じ記録の変換が済んでいない（変換済みの行がready・期限切れ・削除のどれでもない）番組。
 *
 * @see docs/design/retention.md §7.6
 * @module
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { type Database, programMedia, programs } from '@mirune/shared/db';
import type { RevisionWarning } from '@mirune/shared/mirakc-plan';
import { loadTunerReservationStarts } from './reservations';
import { type WarningCounts, withWarningCounts } from './warning-counts';

/**
 * 局ごとの、まだ変換していない番組の数を数える。
 *
 * @param db DBの接続
 * @returns 局のIDから番組の数への対応（0本の局は入れない）
 */
async function countUnconverted(db: Pick<Database, 'select'>): Promise<Map<number, number>> {
  const rows = await db
    .select({ channelId: programs.channelId, count: sql<number>`count(*)::int` })
    .from(programMedia)
    .innerJoin(programs, eq(programMedia.programId, programs.id))
    .where(
      and(
        eq(programMedia.kind, 'broadcast'),
        inArray(programMedia.status, ['recording', 'available']),
        isNull(programMedia.deletedAt),
        isNull(programMedia.convertSkipReason),
        sql`not exists (
          select 1 from program_media as c
          where c.kind = 'converted'
            and c.status in ('ready', 'expired', 'deleted')
            and c.recording_id = ${programMedia.recordingId}
        )`,
      ),
    )
    .groupBy(programs.channelId);
  return new Map(rows.map((r) => [r.channelId, r.count]));
}

/**
 * 保存の前の確認の警告に添える数を読む。
 *
 * @param db DBの接続
 * @returns 予約の開始の件数と、局ごとの変換していない番組の数
 */
export async function loadWarningCounts(db: Pick<Database, 'select'>): Promise<WarningCounts> {
  const [reservationStarts, unconverted] = await Promise.all([
    loadTunerReservationStarts(db),
    countUnconverted(db),
  ]);
  return { reservationStarts, unconverted: Object.fromEntries(unconverted) };
}

/**
 * 警告に、数を読んで足す（保存せずに警告だけを返すAPIが使う）。
 *
 * @param db DBの接続
 * @param warnings 数を足す前の警告
 * @returns 数を足した警告
 */
export async function withUnconverted(
  db: Pick<Database, 'select'>,
  warnings: readonly RevisionWarning[],
): Promise<RevisionWarning[]> {
  return withWarningCounts(warnings, await loadWarningCounts(db));
}
