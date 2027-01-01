import type { Queryable } from '../db/keep-copy';
import { ensureReservationRecording, ensureTimeshiftRecording } from '../db/recordings';
import { type MediaOrigin, type programMedia, programs, recordings } from '../db/schema';

/*
 * 試験で番組の実体（program_media）を入れるときの道具。実体は録画の1回分（recordings）を指すので、先に録画の行を作る
 * （docs/design/program-identity.md §4）。
 */

type MediaInsert = typeof programMedia.$inferInsert;

/** 実体の行に、録画の行を決める材料（記録の番号、予約の番号、どの仕組みで録ったか）を添えたもの */
export type MediaFixture = Omit<MediaInsert, 'recordingId'> & {
  /** 指定すれば、その録画を使う（ほかの材料は見ない） */
  recordingId?: number;
  /** 全録の記録の番号。同じ記録の実体（DRと変換済み）は同じ録画になる */
  mirakcRecorder?: string | null;
  mirakcRecordId?: number | null;
  /** 予約の番号。同じ予約の実体は同じ録画になる */
  reservationId?: number | null;
  /** どの仕組みで録ったか（既定は全録。予約の番号があれば予約） */
  origin?: MediaOrigin;
};

/**
 * 実体のinsert用の値にする。録画の決め方：録画の番号の指定 → 記録の番号 → 予約の番号 → どれもなければ、実体ごとに新しい録画
 * （マイグレーション0032が今ある行を録画にまとめた順と同じ）
 */
export async function withRecording(db: Queryable, fixture: MediaFixture): Promise<MediaInsert> {
  const { recordingId, mirakcRecorder, mirakcRecordId, reservationId, origin, ...values } = fixture;
  if (recordingId !== undefined) return { ...values, recordingId };
  const recordedFrom = values.recordedFrom ?? null;
  if (mirakcRecorder != null && mirakcRecordId != null) {
    return {
      ...values,
      recordingId: await ensureTimeshiftRecording(db, {
        programId: values.programId,
        recorder: mirakcRecorder,
        recordId: mirakcRecordId,
        recordedFrom,
        ...(origin === undefined ? {} : { origin }),
      }),
    };
  }
  if (reservationId != null) {
    return {
      ...values,
      recordingId: await ensureReservationRecording(db, {
        programId: values.programId,
        reservationId,
        recordedFrom,
      }),
    };
  }
  const [created] = await db
    .insert(recordings)
    .values({ programId: values.programId, origin: origin ?? 'timeshift', recordedFrom })
    .returning({ id: recordings.id });
  if (created === undefined) throw new Error('録画の行を作れなかった');
  return { ...values, recordingId: created.id };
}

/** `withRecording`を並びに使う */
export async function withRecordings(
  db: Queryable,
  fixtures: readonly MediaFixture[],
): Promise<MediaInsert[]> {
  const result: MediaInsert[] = [];
  for (const fixture of fixtures) result.push(await withRecording(db, fixture));
  return result;
}

let standaloneSeq = 0;

/**
 * 番組と録画の行だけを作る（実体やほかの表の行が、録画に結ぶ先がほしいとき）。全録の記録の番号を渡せば、同じ記録は同じ録画になる。
 * 番組は録画のために作るので、時刻や名前に意味はない
 */
export async function createRecording(
  db: Queryable,
  input: { channelId: number; mirakcRecorder?: string; mirakcRecordId?: number; startAt?: Date },
): Promise<{ recordingId: number; programId: number }> {
  standaloneSeq += 1;
  const startAt = input.startAt ?? new Date(Date.UTC(2026, 0, 1) + standaloneSeq * 3_600_000);
  const [program] = await db
    .insert(programs)
    .values({
      mirakcProgramId: 8_000_000_000_000 + standaloneSeq,
      channelId: input.channelId,
      eventId: standaloneSeq % 65536,
      startAt,
      endAt: new Date(startAt.getTime() + 1_800_000),
      durationMs: 1_800_000,
      name: `録画用の番組${standaloneSeq}`,
    })
    .returning({ id: programs.id });
  if (program === undefined) throw new Error('番組の行を作れなかった');
  const recordingId =
    input.mirakcRecorder !== undefined && input.mirakcRecordId !== undefined
      ? await ensureTimeshiftRecording(db, {
          programId: program.id,
          recorder: input.mirakcRecorder,
          recordId: input.mirakcRecordId,
          recordedFrom: startAt,
        })
      : (
          await db
            .insert(recordings)
            .values({ programId: program.id, recordedFrom: startAt })
            .returning({ id: recordings.id })
        )[0]?.id;
  if (recordingId === undefined) throw new Error('録画の行を作れなかった');
  return { recordingId, programId: program.id };
}
