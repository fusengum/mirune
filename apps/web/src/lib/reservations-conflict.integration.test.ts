import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  programs,
  runMigrations,
  seed,
  storages,
  tunerHosts,
  tuners,
} from '@mirune/shared/db';
import { type TestService, startTestPostgres } from '@mirune/shared/testing';
import { createReservation, getProgramReservationView } from './reservations';
import { broadcastDayOf } from './guide-time';
import { getTunerSchedule } from './reservation-tuners';

/*
 * 予約の登録の重なりの確認（docs/design/reservation.md §5.2）：予約・視聴用チューナーが1本のとき、別の電波の予約が重なると
 * conflictを返し、forceなら印つきで登録する。同じ電波なら1本で足りる。
 */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let bs1: number;
let bs2: number;
const ARCHIVE_ROOT = '/srv/mirune/archive';
const HOUR = 3_600_000;
let seq = 0;
const now = new Date('2026-11-12T12:00:00Z');
const future = new Date(now.getTime() + 2 * HOUR);

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

beforeEach(async () => {
  await db.execute(
    sql`truncate table reservations, programs, channels, tuners, tuner_hosts, storages, settings restart identity cascade`,
  );
  await seed(db);
  const rows = await db
    .insert(channels)
    .values([
      {
        networkId: 4,
        serviceId: 101,
        mirakcServiceId: 400101,
        name: 'ＢＳ１',
        type: 'BS',
        channel: 'BS15_0',
        transportGroup: 'BS15',
        timeshiftEnabled: false,
      },
      {
        networkId: 4,
        serviceId: 141,
        mirakcServiceId: 400141,
        name: 'ＢＳ２',
        type: 'BS',
        channel: 'BS13_0',
        transportGroup: 'BS13',
        timeshiftEnabled: false,
      },
    ])
    .returning({ id: channels.id });
  bs1 = rows[0]?.id ?? 0;
  bs2 = rows[1]?.id ?? 0;
  const [host] = await db
    .insert(tunerHosts)
    .values({ name: 'local', kind: 'local', baseUrl: null })
    .returning({ id: tunerHosts.id });
  await db.insert(tuners).values({
    hostId: host?.id ?? 0,
    name: 't1',
    band: 'bs_cs',
    role: 'reserve',
    command: 'recpt1',
  });
  await db
    .insert(storages)
    .values({ name: 'archive', kind: 'archive', path: `${ARCHIVE_ROOT}/main`, totalBytes: 1 });
});

async function addProgram(channelId: number, startAt: Date): Promise<number> {
  const n = ++seq;
  const id = 900_000_000_000 + n;
  await db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id,
      mirakcProgramId: id,
      channelId,
      eventId: n,
      startAt,
      endAt: new Date(startAt.getTime() + HOUR),
      durationMs: HOUR,
      name: `番組${n}`,
    });
  return id;
}

describe('createReservation（重なり）', () => {
  it('別の電波の予約が重なるとconflict。forceなら印つきで登録。同じ電波なら足りる', async () => {
    const first = await addProgram(bs1, future);
    const second = await addProgram(bs2, new Date(future.getTime() + 30 * 60_000));
    expect(await createReservation(db, first, { archiveRoot: ARCHIVE_ROOT, now })).toMatchObject({
      status: 'created',
      conflict: false,
    });
    const conflict = await createReservation(db, second, { archiveRoot: ARCHIVE_ROOT, now });
    if (conflict.status !== 'conflict') throw new Error(`重なりが出ない: ${conflict.status}`);
    expect(conflict.conflicts.map((c) => c.programName)).toEqual(['番組1']);
    expect(
      await createReservation(db, second, { archiveRoot: ARCHIVE_ROOT, now, force: true }),
    ).toMatchObject({ status: 'created', conflict: true });
    const same = await addProgram(bs1, new Date(future.getTime() + 20 * 60_000));
    expect(await createReservation(db, same, { archiveRoot: ARCHIVE_ROOT, now })).toMatchObject({
      status: 'created',
      conflict: false,
    });
  });
});

describe('createReservation（同じ開始の重なり）', () => {
  it('開始が同じ別の電波の予約は、あとから入れる側が足りない（先に入れた予約が持ち続ける）', async () => {
    const first = await addProgram(bs1, future);
    const second = await addProgram(bs2, future);
    expect(await createReservation(db, first, { archiveRoot: ARCHIVE_ROOT, now })).toMatchObject({
      status: 'created',
      conflict: false,
    });
    const result = await createReservation(db, second, { archiveRoot: ARCHIVE_ROOT, now });
    expect(result.status).toBe('conflict');
    expect(await getProgramReservationView(db, second, now, ARCHIVE_ROOT)).toMatchObject({
      conflicts: [{ programName: expect.any(String) as string }],
    });
  });
});

describe('getProgramReservationView（予約する前の見込み。docs/design/guide.md §10.2）', () => {
  it('チューナーが足りない見込みなら、押す前に重なる予約を返す。足りれば返さない', async () => {
    const first = await addProgram(bs1, future);
    const second = await addProgram(bs2, new Date(future.getTime() + 30 * 60_000));
    expect(await getProgramReservationView(db, second, now, ARCHIVE_ROOT)).toMatchObject({
      canReserve: true,
      conflicts: null,
      blocked: null,
    });
    const created = await createReservation(db, first, { archiveRoot: ARCHIVE_ROOT, now });
    if (created.status !== 'created') throw new Error(`予約できなかった: ${created.status}`);
    const view = await getProgramReservationView(db, second, now, ARCHIVE_ROOT);
    expect(view?.conflicts?.map((c) => c.id)).toEqual([created.id]);
    expect(view?.blocked).toBeNull();
    // 見込みを調べても、予約は増えない
    const again = await createReservation(db, second, { archiveRoot: ARCHIVE_ROOT, now });
    expect(again.status).toBe('conflict');
  });

  it('受信できる予約・視聴用のチューナーがなければ、押す前に理由を返す', async () => {
    await db.delete(tuners);
    const programId = await addProgram(bs1, future);
    expect(await getProgramReservationView(db, programId, now, ARCHIVE_ROOT)).toMatchObject({
      canReserve: true,
      conflicts: null,
      blocked: 'no_reserve_tuner',
    });
  });
});

describe('getTunerSchedule（予約の画面のチューナーごと。docs/design/reservation.md §15.2）', () => {
  it('チューナーで録る予約をチューナーの列に、録画できない見込みを別の列に置く', async () => {
    const first = await addProgram(bs1, future);
    const second = await addProgram(bs2, future);
    await createReservation(db, first, { archiveRoot: ARCHIVE_ROOT, now });
    await createReservation(db, second, { archiveRoot: ARCHIVE_ROOT, now, force: true });
    const schedule = await getTunerSchedule(db, broadcastDayOf(future));
    expect(
      schedule.columns.map((c) => [c.label, c.bands, c.items.map((i) => i.programId)]),
    ).toEqual([['チューナー1', 'BS・CS', [first]]]);
    expect(schedule.missed.map((i) => i.programId)).toEqual([second]);
    expect(schedule.short).toHaveLength(1);
    expect(schedule.timeshiftCount).toBe(0);
  });
});
