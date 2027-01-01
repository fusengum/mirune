/**
 * 予約の重なりの計算と「チューナー不足」の通知。
 *
 * 予約の同期（`./sync`）のたびに全予約を計算し直し、新しく足りなくなった予約にはconflictフラグと通知、
 * 足りるようになった予約はフラグを外す（通知しない）。通知は予約ごとに1回。
 * 計算そのものは`@mirune/shared/domain`のplanReservations（副作用なし）。
 *
 * @see docs/design/reservation.md §5.2
 * @module
 */
import { eq } from 'drizzle-orm';
import { loadPlanReservations, loadReserveTuners, reservations } from '@mirune/shared/db';
import { formatReservationStart, planReservations } from '@mirune/shared/domain';
import type { Deps } from '../deps';
import { raiseNotification } from '../notify';

/** {@link recomputeConflicts}の結果 */
export interface ConflictSummary {
  /** 重なってチューナーが足りない予約の数 */
  conflicting: number;
  /** この回に足りなくなった（フラグを立てて通知した）予約の数 */
  raised: number;
  /** この回に足りるようになった（フラグを外した）予約の数 */
  cleared: number;
}

/**
 * 全予約の重なりを計算し直し、conflictフラグと通知を更新する。何度呼んでも同じ結果になる。
 *
 * @param deps coordinatorの依存
 * @returns 重なっている予約の数と、この回にフラグを立てた数・外した数
 */
export async function recomputeConflicts(deps: Deps): Promise<ConflictSummary> {
  const { db, log, now } = deps;
  const at = now();
  const [tuners, plan] = await Promise.all([loadReserveTuners(db), loadPlanReservations(db, at)]);
  // 予約・視聴用のチューナーが1本もなければ、重なりの計算はできない（登録の時点で断っている。割り当てを外したあとの
  // 予約は、録画の仕組みが開始の失敗として知らせる）
  if (tuners.length === 0) return { conflicting: 0, raised: 0, cleared: 0 };
  const { conflicts } = planReservations(tuners, plan);
  const summary: ConflictSummary = { conflicting: conflicts.size, raised: 0, cleared: 0 };
  const current = await db
    .select({ id: reservations.id, conflict: reservations.conflict })
    .from(reservations)
    .where(eq(reservations.mode, 'tuner'));
  const flagged = new Map(current.map((row) => [row.id, row.conflict]));

  for (const r of plan) {
    const should = conflicts.has(r.id);
    const was = flagged.get(r.id) ?? false;
    if (should === was) continue;
    await db.update(reservations).set({ conflict: should }).where(eq(reservations.id, r.id));
    if (!should) {
      summary.cleared += 1;
      continue;
    }
    summary.raised += 1;
    log.warn(
      { reservationId: r.id, startAt: r.startAt, program: r.programName },
      '同じ時間帯の予約が多く、チューナーが足りない見込み',
    );
    // 同じ時間帯に重なる予約の数（本文用）
    const overlapping = plan.filter(
      (o) => o.startAt.getTime() < r.endAt.getTime() && o.endAt.getTime() > r.startAt.getTime(),
    ).length;
    await raiseNotification(deps, {
      kind: 'reservation_conflict',
      severity: 'warning',
      message: `${formatReservationStart(r.startAt)}に予約が${overlapping}本重なり、チューナーが足りません。『${r.programName}』（${r.channelName}）は録画できない見込みです。予約の一覧で、同じ時間帯の予約を確認してください。`,
      payload: { reservationId: r.id, startAt: r.startAt.toISOString() },
      dedupeKey: `reservation_conflict:${r.id}`,
      once: true,
    });
  }
  return summary;
}
