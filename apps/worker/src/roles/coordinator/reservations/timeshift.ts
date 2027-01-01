/**
 * 全録している局の番組の予約（mode = timeshift）の片づけ。
 *
 * チューナーも録画の仕組みも使わず、放送が終わったら全録の録画を「残す」。残すとその記録は、残した番組と同じく
 * 残す時間帯の外でも変換され、DRのコピーも始まる（既存の仕組みに乗る）。
 * 放送が終わってから少し待っても全録の記録がなければ、全録が止まっていたものとして失敗にして通知する。
 * 突き合わせ（reconcile）と予約の同期の両方から呼ばれる。
 *
 * @see docs/design/reservation.md §3.5
 * @module
 */
import { and, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import {
  channels,
  insertKeep,
  programMedia,
  programs,
  recordings,
  reservations,
} from '@mirune/shared/db';
import {
  TIMESHIFT_SETTLE_GRACE_MS,
  describeReservationFailure,
  formatReservationStart,
} from '@mirune/shared/domain';
import type { Deps } from '../deps';
import { raiseNotification } from '../notify';

/** {@link settleTimeshiftReservations}の結果 */
export interface TimeshiftSettleSummary {
  /** この回に「残す」にした予約の数 */
  kept: number;
  /** この回に失敗にした予約の数 */
  failed: number;
}

/**
 * 放送が終わった全録の局の予約を片づける。何度呼んでも同じ結果になる。
 * 突き合わせ（reconcile）と予約の同期の両方から呼ぶ（記録の行は突き合わせが作るので、順序に頼らない）。
 *
 * @param deps coordinatorの依存
 * @returns 残した数と失敗にした数
 */
export async function settleTimeshiftReservations(deps: Deps): Promise<TimeshiftSettleSummary> {
  const { db, log, now } = deps;
  const at = now();
  const summary: TimeshiftSettleSummary = { kept: 0, failed: 0 };
  const due = await db
    .select({
      reservation: reservations,
      name: programs.name,
      startAt: programs.startAt,
      channelName: channels.name,
    })
    .from(reservations)
    .innerJoin(programs, eq(programs.id, reservations.programId))
    .innerJoin(channels, eq(channels.id, reservations.channelId))
    .where(
      and(
        eq(reservations.mode, 'timeshift'),
        inArray(reservations.status, ['pending', 'scheduled']),
        lte(reservations.endAt, at),
        isNull(reservations.mediaId),
      ),
    );
  if (due.length === 0) return summary;

  for (const { reservation, name, startAt, channelName } of due) {
    // 全録の記録（録画中・残っている・コピー済み）があれば残す。記録は複数に分かれていてもよい
    const [record] = await db
      .select({ id: programMedia.id })
      .from(programMedia)
      .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
      .where(
        and(
          eq(programMedia.programId, reservation.programId),
          eq(programMedia.kind, 'broadcast'),
          eq(recordings.origin, 'timeshift'),
          inArray(programMedia.status, ['recording', 'available', 'copied']),
          isNull(programMedia.deletedAt),
        ),
      )
      .limit(1);
    if (record !== undefined) {
      await db.transaction(async (tx) => {
        // 持ち主は予約の作った人（いなければ共通。docs/design/users.md §8）
        await insertKeep(tx, { programId: reservation.programId, userId: reservation.createdBy });
        await tx
          .update(reservations)
          .set({ status: 'finished', mediaId: record.id, syncedAt: at })
          .where(and(eq(reservations.id, reservation.id), isNull(reservations.mediaId)));
      });
      summary.kept += 1;
      log.info(
        { reservationId: reservation.id, programId: reservation.programId },
        '全録の局の予約：放送が終わったので残した',
      );
      continue;
    }
    // 記録がまだない。突き合わせの遅れを待ち、それでもなければ全録が止まっていたものとする
    if (at.getTime() - reservation.endAt.getTime() < TIMESHIFT_SETTLE_GRACE_MS) continue;
    const [updated] = await db
      .update(reservations)
      .set({ status: 'failed', failedReason: 'timeshift-down', syncedAt: at })
      .where(
        and(
          eq(reservations.id, reservation.id),
          sql`${reservations.status} in ('pending', 'scheduled')`,
        ),
      )
      .returning({ id: reservations.id });
    if (updated === undefined) continue;
    summary.failed += 1;
    log.warn(
      { reservationId: reservation.id, programId: reservation.programId },
      '全録の局の予約：放送が終わっても全録の記録がない',
    );
    await raiseNotification(deps, {
      kind: 'reservation_failed',
      severity: 'error',
      message: `予約した『${name}』（${formatReservationStart(startAt)}\u3000${channelName}）を録画できませんでした。${describeReservationFailure('timeshift-down')}全録の状態を確認してください。`,
      payload: { reservationId: reservation.id, programId: reservation.programId },
      dedupeKey: `reservation_failed:${reservation.id}`,
      once: true,
    });
  }
  return summary;
}
