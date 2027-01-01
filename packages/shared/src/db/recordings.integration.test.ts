import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestService, startTestPostgres } from '../testing';
import { type DatabaseHandle, createDb } from './client';
import { runMigrations } from './migrate';
import { ensureReservationRecording, ensureTimeshiftRecording } from './recordings';
import { channels, programs, recordings } from './schema';

/* 録画1回分の表の作成（docs/design/program-identity.md §4） */

const migrationsFolder = fileURLToPath(new URL('./migrations', import.meta.url));
const REC = 'ch_3273801040';
const NET = 32738;
const SVC = 1040;
const programIdOf = (eventId: number) => NET * 10 ** 10 + SVC * 10 ** 5 + eventId;

let pg: TestService;
let handle: DatabaseHandle;
let channelId: number;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 2 });
  await runMigrations(handle.db, migrationsFolder);
  const [channel] = await handle.db
    .insert(channels)
    .values({
      networkId: NET,
      serviceId: SVC,
      mirakcServiceId: NET * 100000 + SVC,
      name: 'テスト局',
      transportGroup: 'GR27',
      channel: '27',
      type: 'GR',
    })
    .returning({ id: channels.id });
  channelId = channel?.id ?? 0;
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
});

const at = (iso: string) => new Date(iso);

async function addProgram(eventId: number, startIso: string): Promise<number> {
  const id = programIdOf(eventId);
  await handle.db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id,
      mirakcProgramId: id,
      channelId,
      eventId,
      startAt: at(startIso),
      endAt: new Date(at(startIso).getTime() + 3_600_000),
      durationMs: 3_600_000,
      name: `番組${eventId}`,
    });
  return id;
}

describe('ensureTimeshiftRecording / ensureReservationRecording', () => {
  it('記録（予約）ごとに1行。すでにあれば同じ番号を返し、録画の頭は動かさない', async () => {
    const programId = await addProgram(1, '2026-11-10T10:00:00Z');
    const first = await ensureTimeshiftRecording(handle.db, {
      programId,
      recorder: REC,
      recordId: 100,
      recordedFrom: at('2026-11-10T10:00:01Z'),
    });
    const again = await ensureTimeshiftRecording(handle.db, {
      programId,
      recorder: REC,
      recordId: 100,
      recordedFrom: at('2026-11-10T09:00:00Z'),
    });
    expect(again).toBe(first);
    const [row] = await handle.db
      .select()
      .from(recordings)
      .where(sql`id = ${first}`);
    expect(row).toMatchObject({ origin: 'timeshift', recordedFrom: at('2026-11-10T10:00:01Z') });

    const [reservation] = await handle.db.execute<{ id: string }>(
      sql`INSERT INTO reservations (start_at, end_at, backend, channel_id, mode, program_id, status)
          VALUES (${'2026-11-10T10:00:00Z'}::timestamptz, ${'2026-11-10T11:00:00Z'}::timestamptz, 'mirakc', ${channelId}, 'tuner',
            ${programId}, 'finished') RETURNING id`,
    );
    const reservationId = Number(reservation?.id);
    const r1 = await ensureReservationRecording(handle.db, {
      programId,
      reservationId,
      recordedFrom: at('2026-11-10T10:00:00Z'),
    });
    expect(
      await ensureReservationRecording(handle.db, { programId, reservationId, recordedFrom: null }),
    ).toBe(r1);
    const [rr] = await handle.db
      .select()
      .from(recordings)
      .where(sql`id = ${r1}`);
    expect(rr).toMatchObject({ origin: 'reservation', reservationId, mirakcRecorder: null });
  });
});
