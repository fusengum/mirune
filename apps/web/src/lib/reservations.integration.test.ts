import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  programMedia,
  programs,
  reservations,
  runMigrations,
  seed,
  storages,
  tunerHosts,
  tuners,
} from '@mirune/shared/db';
import { type TestService, startTestPostgres, withRecording } from '@mirune/shared/testing';
import {
  cancelReservation,
  createReservation,
  getProgramReservationView,
  listReservations,
  loadReserveWindows,
} from './reservations';

/*
 * 予約の登録（web側）を本物のPostgresで確かめる：全録している局は「全録から残す」、それ以外は予約・視聴用チューナーで録る、
 * 受けられるチューナーがなければ予約できない、同じ番組は1つ、取り消し、一覧。
 */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let nhk: number;
let bs: number;
let archiveId: number;
const ARCHIVE_ROOT = '/srv/mirune/archive';
const HOUR = 3_600_000;
let seq = 0;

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
    sql`truncate table reservations, program_media, programs, channels, tuners, tuner_hosts, storages, settings restart identity cascade`,
  );
  await seed(db);
  const rows = await db
    .insert(channels)
    .values([
      {
        networkId: 32736,
        serviceId: 1024,
        mirakcServiceId: 3273601024,
        name: 'ＮＨＫ総合',
        type: 'GR',
        channel: '27',
        transportGroup: 'GR27',
        timeshiftEnabled: true,
      },
      {
        networkId: 4,
        serviceId: 101,
        mirakcServiceId: 400101,
        name: 'ＮＨＫ\u3000ＢＳ',
        type: 'BS',
        channel: 'BS15_0',
        transportGroup: 'BS15',
        timeshiftEnabled: false,
      },
    ])
    .returning({ id: channels.id });
  nhk = rows[0]?.id ?? 0;
  bs = rows[1]?.id ?? 0;
  const [host] = await db
    .insert(tunerHosts)
    .values({ name: 'local', kind: 'local', baseUrl: null })
    .returning({ id: tunerHosts.id });
  await db.insert(tuners).values({
    hostId: host?.id ?? 0,
    name: 't1',
    band: 'any',
    role: 'reserve',
    command: 'recpt1',
  });
  const [archive] = await db
    .insert(storages)
    .values({
      name: 'archive',
      kind: 'archive',
      path: `${ARCHIVE_ROOT}/main`,
      totalBytes: 1_000_000,
    })
    .returning({ id: storages.id });
  archiveId = archive?.id ?? 0;
});

async function addProgram(channelId: number, startAt: Date, durationMs = HOUR): Promise<number> {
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
      endAt: new Date(startAt.getTime() + durationMs),
      durationMs,
      name: `番組${n}`,
    });
  return id;
}

const now = new Date('2026-11-12T12:00:00Z');
const future = new Date(now.getTime() + 2 * HOUR);

describe('createReservation', () => {
  it('全録していない局は予約・視聴用チューナーで録る（録画先は保存先の下のreserve/）', async () => {
    const programId = await addProgram(bs, future);
    const result = await createReservation(db, programId, { archiveRoot: ARCHIVE_ROOT, now });
    expect(result).toMatchObject({ status: 'created', mode: 'tuner', startAt: future });
    const [row] = await db.select().from(reservations);
    expect(row).toMatchObject({
      mode: 'tuner',
      backend: 'mirakc',
      status: 'pending',
      storageId: archiveId,
      priority: 1,
    });
    expect(row?.contentPath).toBe(`main/reserve/ＮＨＫ\u3000ＢＳ/2026/11/${programId}.ts`);
    // 同じ番組は1つ
    expect(await createReservation(db, programId, { archiveRoot: ARCHIVE_ROOT, now })).toEqual({
      status: 'already_reserved',
    });
  });

  it('全録している局の番組は、全録の録画を放送後に残す予約になる。放送中なら「残す」を使う', async () => {
    const programId = await addProgram(nhk, future);
    const result = await createReservation(db, programId, { archiveRoot: ARCHIVE_ROOT, now });
    expect(result).toMatchObject({ status: 'created', mode: 'timeshift' });
    const [row] = await db.select().from(reservations);
    expect(row).toMatchObject({ mode: 'timeshift', backend: 'none', status: 'scheduled' });
    expect(row?.contentPath).toBeNull();

    const airing = await addProgram(nhk, new Date(now.getTime() - 10 * 60_000));
    expect(await createReservation(db, airing, { archiveRoot: ARCHIVE_ROOT, now })).toEqual({
      status: 'airing',
    });
    // 全録していない局の放送中の番組は予約できる（途中から録る）
    const airingBs = await addProgram(bs, new Date(now.getTime() - 10 * 60_000));
    expect(await createReservation(db, airingBs, { archiveRoot: ARCHIVE_ROOT, now })).toMatchObject(
      { status: 'created', mode: 'tuner' },
    );
  });

  it('終わった番組、受けられるチューナーがない局、保存先がないときは予約できない', async () => {
    const ended = await addProgram(bs, new Date(now.getTime() - 3 * HOUR));
    expect(await createReservation(db, ended, { archiveRoot: ARCHIVE_ROOT, now })).toEqual({
      status: 'ended',
    });
    expect(await createReservation(db, 1, { archiveRoot: ARCHIVE_ROOT, now })).toEqual({
      status: 'not_found',
    });

    await db.update(tuners).set({ band: 'gr' });
    const programId = await addProgram(bs, future);
    expect(await createReservation(db, programId, { archiveRoot: ARCHIVE_ROOT, now })).toEqual({
      status: 'no_reserve_tuner',
    });

    await db.update(tuners).set({ band: 'any' });
    await db.update(storages).set({ enabled: false });
    expect(await createReservation(db, programId, { archiveRoot: ARCHIVE_ROOT, now })).toEqual({
      status: 'no_archive',
    });
  });
});

describe('cancelReservation / getProgramReservationView / listReservations', () => {
  it('取り消すと一覧から消え、同じ番組をもう一度予約できる', async () => {
    const programId = await addProgram(bs, future);
    const created = await createReservation(db, programId, { archiveRoot: ARCHIVE_ROOT, now });
    if (created.status !== 'created') throw new Error('予約できなかった');

    const view = await getProgramReservationView(db, programId, now, ARCHIVE_ROOT);
    expect(view).toMatchObject({ canReserve: false, mode: 'tuner' });
    expect(view?.card).toMatchObject({ id: created.id, status: 'pending' });

    let lists = await listReservations(db, now);
    expect(lists.upcoming.map((r) => r.id)).toEqual([created.id]);
    expect(lists.results).toEqual([]);

    expect(await cancelReservation(db, created.id)).toBe('cancelled');
    expect(await cancelReservation(db, created.id)).toBe('already_done');
    expect(await cancelReservation(db, 99_999)).toBe('not_found');
    lists = await listReservations(db, now);
    expect(lists.upcoming).toEqual([]);
    // 取り消しは「録れなかった予約」に出さない
    expect(lists.results).toEqual([]);

    const again = await getProgramReservationView(db, programId, now, ARCHIVE_ROOT);
    expect(again).toMatchObject({ card: null, canReserve: true });
    expect(
      await createReservation(db, programId, { archiveRoot: ARCHIVE_ROOT, now }),
    ).toMatchObject({
      status: 'created',
    });
  });

  it('結果の行は、取り込んだDRの長さと再生の入口を持つ', async () => {
    const programId = await addProgram(bs, new Date(now.getTime() - 2 * HOUR));
    const [row] = await db
      .insert(reservations)
      .values({
        programId,
        channelId: bs,
        mode: 'tuner',
        backend: 'mirakc',
        status: 'finished',
        startAt: new Date(now.getTime() - 2 * HOUR),
        endAt: new Date(now.getTime() - HOUR),
      })
      .returning({ id: reservations.id });
    const [dr] = await db
      .insert(programMedia)
      .values(
        await withRecording(db, {
          programId,
          kind: 'broadcast',
          status: 'recorded',
          origin: 'reservation',
          reservationId: row?.id ?? 0,
          storageId: archiveId,
          path: `${ARCHIVE_ROOT}/main/reserve/x/${programId}.ts`,
          sizeBytes: 100,
          durationMs: 50 * 60_000,
          isPartial: true,
        }),
      )
      .returning({ id: programMedia.id });
    await db
      .update(reservations)
      .set({ mediaId: dr?.id ?? null })
      .where(eq(reservations.id, row?.id ?? 0));

    const lists = await listReservations(db, now);
    expect(lists.results).toHaveLength(1);
    expect(lists.results[0]).toMatchObject({
      status: 'finished',
      recordedMs: 50 * 60_000,
      isPartial: true,
      watchMediaId: dr?.id,
    });
  });
});

describe('録画中の予約の行（recording_file）', () => {
  it('これからの予約の録画中の行が、始めから再生する実体の番号を持つ', async () => {
    const programId = await addProgram(bs, new Date(now.getTime() - 10 * 60_000));
    const [row] = await db
      .insert(reservations)
      .values({
        programId,
        channelId: bs,
        mode: 'tuner',
        backend: 'mirakc',
        status: 'recording',
        startAt: new Date(now.getTime() - 10 * 60_000),
        endAt: new Date(now.getTime() + 50 * 60_000),
      })
      .returning({ id: reservations.id });
    const [open] = await db
      .insert(programMedia)
      .values(
        await withRecording(db, {
          programId,
          kind: 'broadcast',
          status: 'recording_file',
          origin: 'reservation',
          reservationId: row?.id ?? 0,
          storageId: archiveId,
          path: `${ARCHIVE_ROOT}/main/reserve/x/${programId}.ts`,
          recordedFrom: new Date(now.getTime() - 10 * 60_000),
        }),
      )
      .returning({ id: programMedia.id });
    await db
      .update(reservations)
      .set({ mediaId: open?.id ?? null })
      .where(eq(reservations.id, row?.id ?? 0));

    const lists = await listReservations(db, now);
    expect(lists.upcoming).toHaveLength(1);
    expect(lists.upcoming[0]).toMatchObject({
      status: 'recording',
      watchMediaId: open?.id,
      recordedMs: null,
    });
    expect(lists.results).toEqual([]);
  });
});

describe('loadReserveWindows（設定の保存の確認の文が使う。mirakc-configが反映を延ばす条件と同じ）', () => {
  it('Bで録る予約だけ、先の時刻まで取り出す。EDCBや終わった予約、先すぎる予約は含めない', async () => {
    const a = await addProgram(bs, new Date(now.getTime() + 10 * 60_000));
    const b = await addProgram(bs, new Date(now.getTime() + 40 * HOUR));
    const c = await addProgram(bs, new Date(now.getTime() + 20 * 60_000));
    for (const id of [a, b, c]) {
      await createReservation(db, id, { archiveRoot: ARCHIVE_ROOT, now });
    }
    // cはEDCBに送る予約として、含めない
    await db.update(reservations).set({ backend: 'edcb' }).where(eq(reservations.programId, c));
    const windows = await loadReserveWindows(db, now);
    expect(windows).toEqual([
      {
        startAt: new Date(now.getTime() + 10 * 60_000).toISOString(),
        endAt: new Date(now.getTime() + 70 * 60_000).toISOString(),
        recording: false,
      },
    ]);
    await db.update(reservations).set({ status: 'recording' }).where(eq(reservations.programId, a));
    expect((await loadReserveWindows(db, now))[0]?.recording).toBe(true);
  });
});
