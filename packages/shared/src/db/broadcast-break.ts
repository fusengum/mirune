/**
 * 放送休止（番組情報に番組がない時間帯）にいる局の絞り込み。
 *
 * 判定そのものは`domain/broadcast-break.ts`（副作用なし）にある。coordinatorの通知（全録の止まり）と、
 * 管理コマンドの更新後の確認が、同じ判定を使う。読むのはchannelsとprograms。
 *
 * @see docs/design/broadcast-break.md §2
 * @module
 */
import { and, gt, inArray, lt } from 'drizzle-orm';
import { BREAK_GRACE_MS, type ProgramSpan, broadcastBreakAt } from '../domain/broadcast-break';
import type { Queryable } from './keep-copy';
import { channels, programs } from './schema';

/** 前後に読む番組の範囲。休止がこれより長ければ、休止とは見なさない（守る側に倒す） */
const LOOKAROUND_MS = 12 * 3_600_000;

const recorderOf = (mirakcServiceId: number): string => `ch_${mirakcServiceId}`;

/**
 * recorder（`ch_<サービスID>`）のうち、その時刻に放送休止の局を返す。
 *
 * 局が見つからない、番組情報が取れていない局は含まれない（休止と言い切れないものは休止にしない）。
 *
 * @param db 問い合わせ先のDB（トランザクションでもよい）
 * @param recorders 調べるrecorderの名前
 * @param at 休止かどうかを調べる時刻
 * @param graceMs 休止の始まりと終わりに許す誤差（ミリ秒）
 * @returns 休止中のrecorderの名前の集合
 */
export async function recordersInBroadcastBreak(
  db: Queryable,
  recorders: readonly string[],
  at: Date,
  graceMs: number = BREAK_GRACE_MS,
): Promise<Set<string>> {
  const result = new Set<string>();
  const serviceIds = recorders.flatMap((recorder) => {
    const id = Number(/^ch_(\d+)$/.exec(recorder)?.[1] ?? Number.NaN);
    return Number.isNaN(id) ? [] : [id];
  });
  if (serviceIds.length === 0) return result;

  const channelRows = await db
    .select({ id: channels.id, serviceId: channels.mirakcServiceId })
    .from(channels)
    .where(inArray(channels.mirakcServiceId, serviceIds));
  if (channelRows.length === 0) return result;

  const rows = await db
    .select({ channelId: programs.channelId, startAt: programs.startAt, endAt: programs.endAt })
    .from(programs)
    .where(
      and(
        inArray(
          programs.channelId,
          channelRows.map((c) => c.id),
        ),
        lt(programs.startAt, new Date(at.getTime() + LOOKAROUND_MS)),
        gt(programs.endAt, new Date(at.getTime() - LOOKAROUND_MS)),
      ),
    );
  const spansBy = new Map<number, ProgramSpan[]>();
  for (const row of rows) {
    const list = spansBy.get(row.channelId);
    if (list === undefined) spansBy.set(row.channelId, [row]);
    else list.push(row);
  }
  for (const channel of channelRows) {
    const spans = spansBy.get(channel.id) ?? [];
    if (broadcastBreakAt(spans, at, graceMs) !== null) result.add(recorderOf(channel.serviceId));
  }
  return result;
}

/**
 * {@link recordersInBroadcastBreak}の1局版。局が見つからないときはfalse。
 *
 * @param db 問い合わせ先のDB（トランザクションでもよい）
 * @param recorder 調べるrecorderの名前
 * @param at 休止かどうかを調べる時刻
 * @param graceMs 休止の始まりと終わりに許す誤差（ミリ秒）
 * @returns 休止中ならtrue
 */
export async function isInBroadcastBreak(
  db: Queryable,
  recorder: string,
  at: Date,
  graceMs: number = BREAK_GRACE_MS,
): Promise<boolean> {
  return (await recordersInBroadcastBreak(db, [recorder], at, graceMs)).has(recorder);
}
