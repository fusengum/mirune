/**
 * 録画1回分（recordings）の作成。
 *
 * @see docs/design/program-identity.md §4
 * @module
 */
import { and, eq } from 'drizzle-orm';
import type { MediaOrigin } from './schema';
import { recordings } from './schema';
import type { Queryable } from './keep-copy';

/**
 * すでに上書きされた番組の数を数えるSQL（読むのみ）。
 *
 * 更新の前に今のDBで数える。録画の頭が、番組の開始の24時間前から終了の24時間後までの外にある番組が、
 * 上書きの跡のある番組である。マイグレーション0032は、こうした録画を別の番組の行に分ける
 * （分けたあとに数えると0になる）。
 *
 * @see docs/design/program-identity.md §6.5
 */
export const COUNT_OVERWRITTEN_PROGRAMS_SQL = `select count(distinct m.program_id)
from program_media m join programs p on p.id = m.program_id
where m.recorded_from < p.start_at - interval '24 hours'
   or m.recorded_from > p.end_at + interval '24 hours'`;

/**
 * 全録の記録1つの録画のidを返す。なければ作る。録画の頭は最初に見た値のまま変えない。
 *
 * @param db 書き込み先のDB
 * @param input 番組、recorder（mirakcの記録先の名前）、record id、録画の頭、録画の出どころ（省略時は`timeshift`）
 * @returns recordingsのid
 * @throws 作った行も、同時に作られた行も見つからないとき
 */
export async function ensureTimeshiftRecording(
  db: Queryable,
  input: {
    programId: number;
    recorder: string;
    recordId: number;
    recordedFrom: Date | null;
    origin?: MediaOrigin;
  },
): Promise<number> {
  const find = async (): Promise<number | undefined> => {
    const [row] = await db
      .select({ id: recordings.id })
      .from(recordings)
      .where(
        and(
          eq(recordings.mirakcRecorder, input.recorder),
          eq(recordings.mirakcRecordId, input.recordId),
        ),
      );
    return row?.id;
  };
  const found = await find();
  if (found !== undefined) return found;
  const [created] = await db
    .insert(recordings)
    .values({
      programId: input.programId,
      origin: input.origin ?? 'timeshift',
      mirakcRecorder: input.recorder,
      mirakcRecordId: input.recordId,
      recordedFrom: input.recordedFrom,
    })
    .onConflictDoNothing()
    .returning({ id: recordings.id });
  if (created !== undefined) return created.id;
  // 同時に別の処理が作った
  const again = await find();
  if (again === undefined) throw new Error('録画の行を作れなかった');
  return again;
}

/**
 * 予約で録った録画のidを返す。なければ作る。
 *
 * @param db 書き込み先のDB
 * @param input 番組、予約、録画の頭
 * @returns recordingsのid
 * @throws 作った行も、同時に作られた行も見つからないとき
 */
export async function ensureReservationRecording(
  db: Queryable,
  input: { programId: number; reservationId: number; recordedFrom: Date | null },
): Promise<number> {
  const find = async (): Promise<number | undefined> => {
    const [row] = await db
      .select({ id: recordings.id })
      .from(recordings)
      .where(eq(recordings.reservationId, input.reservationId));
    return row?.id;
  };
  const found = await find();
  if (found !== undefined) return found;
  const [created] = await db
    .insert(recordings)
    .values({
      programId: input.programId,
      origin: 'reservation',
      reservationId: input.reservationId,
      recordedFrom: input.recordedFrom,
    })
    .onConflictDoNothing()
    .returning({ id: recordings.id });
  if (created !== undefined) return created.id;
  const again = await find();
  if (again === undefined) throw new Error('録画の行を作れなかった');
  return again;
}
