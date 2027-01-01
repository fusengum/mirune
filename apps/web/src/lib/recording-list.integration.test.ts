import { fileURLToPath } from 'node:url';
import { type SQL, and, asc, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  keepOwners,
  keeps,
  programMedia,
  programs,
  reservations,
  runMigrations,
  seed,
  storages,
  users,
} from '@mirune/shared/db';
import { type TestService, startTestPostgres, withRecording } from '@mirune/shared/testing';
import { defaultProgramFilter } from './program-filter';
import { conditionClauses, playableProgram, recordingListProgram } from './programs';

/*
 * 録画一覧の条件（残した番組・予約で録った番組）を、番組ごとにexistsで聞く書き方と、少ない側から番号を集める書き方で
 * 比べる。どの人から見ても、同じ番組が選ばれること（本物のPostgres）
 */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let alice = 0;
let bob = 0;

/** 番組ごとにexistsで聞く書き方（比べる相手） */
const existsKept = (userId: number | null): SQL =>
  userId === null
    ? sql`exists (select 1 from keep_owners o where o.program_id = ${programs.id} and o.user_id is null)`
    : sql`exists (select 1 from keep_owners o where o.program_id = ${programs.id}
        and (o.user_id is null or o.user_id = ${userId}))`;
const existsReserved = (userId: number | null): SQL =>
  sql`exists (select 1 from program_media m join recordings rec on rec.id = m.recording_id
  left join reservations r on r.id = rec.reservation_id
  where m.program_id = ${programs.id}
  and rec.origin in ('reservation', 'edcb') and m.deleted_at is null
  and ${userId === null ? sql`r.created_by is null` : sql`(r.created_by is null or r.created_by = ${userId})`})`;
const existsList = (userId: number | null): SQL =>
  sql`(${playableProgram} and (${existsKept(userId)} or ${existsReserved(userId)}))`;

const idsWhere = async (where: SQL | undefined): Promise<number[]> =>
  (
    await db
      .select({ id: programs.id })
      .from(programs)
      .where(and(sql`${programs.id} between 1 and 99`, where))
      .orderBy(asc(programs.id))
  ).map((row) => row.id);

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  await seed(db);

  const [a, b] = await db
    .insert(users)
    .values([
      { login: 'viewer:list-alice', displayName: 'あ' },
      { login: 'viewer:list-bob', displayName: 'い' },
    ])
    .returning({ id: users.id });
  alice = a?.id ?? 0;
  bob = b?.id ?? 0;
  const [storage] = await db
    .insert(storages)
    .values({ name: 'list', kind: 'archive', path: '/srv/mirune/archive/list' })
    .returning({ id: storages.id });
  const [channel] = await db
    .insert(channels)
    .values({
      networkId: 32736,
      serviceId: 1040,
      mirakcServiceId: 3273601040,
      name: '一覧の局',
      type: 'GR',
      channel: '27',
      transportGroup: 'GR27',
    })
    .returning({ id: channels.id });
  if (storage === undefined || channel === undefined) throw new Error('準備に失敗した');
  const base = Date.parse('2026-11-01T12:00:00Z');

  for (let id = 1; id <= 13; id += 1) {
    const startAt = new Date(base + id * 3_600_000);
    await db
      .insert(programs)
      .overridingSystemValue()
      .values({
        id,
        mirakcProgramId: id,
        channelId: channel.id,
        eventId: id,
        startAt,
        endAt: new Date(startAt.getTime() + 1_800_000),
        durationMs: 1_800_000,
        name: `番組${id}`,
      });
  }

  const converted = { kind: 'converted', status: 'ready', quality: 'standard' } as const;
  const media = async (
    programId: number,
    over: Partial<Parameters<typeof withRecording>[1]> = {},
  ): Promise<void> => {
    await db.insert(programMedia).values(
      await withRecording(db, {
        programId,
        ...converted,
        storageId: storage.id,
        path: `/srv/mirune/archive/list/${programId}.mp4`,
        ...over,
      }),
    );
  };
  const reservation = async (programId: number, createdBy: number | null): Promise<number> => {
    const [row] = await db
      .insert(reservations)
      .values({
        programId,
        channelId: channel.id,
        mode: 'tuner',
        backend: 'mirakc',
        status: 'finished',
        startAt: new Date(base),
        endAt: new Date(base + 1_800_000),
        createdBy,
      })
      .returning({ id: reservations.id });
    if (row === undefined) throw new Error('予約を作れなかった');
    return row.id;
  };
  const keep = async (programId: number, owners: (number | null)[]): Promise<void> => {
    await db.insert(keeps).values({ programId });
    await db.insert(keepOwners).values(owners.map((userId) => ({ programId, userId })));
  };

  // 1：自分（alice）が残した 2：共通で残した（DRのみ） 3：bobだけが残した
  await media(1);
  await keep(1, [alice]);
  await media(2, { kind: 'broadcast', status: 'available', quality: null, path: null });
  await keep(2, [null]);
  await media(3);
  await keep(3, [bob]);
  // 4：aliceの予約 5：bobの予約 6：作った人のいない予約 7：予約の行がないEDCBの録画
  await media(4, { reservationId: await reservation(4, alice) });
  await media(5, { reservationId: await reservation(5, bob) });
  await media(6, { reservationId: await reservation(6, null) });
  await media(7, { origin: 'edcb' });
  // 8：aliceが残し、bobが予約した
  await media(8, { reservationId: await reservation(8, bob) });
  await keep(8, [alice]);
  // 9：全録だけ
  await media(9, { kind: 'broadcast', status: 'available', quality: null, path: null });
  // 10：aliceの予約の録画は削除済み。全録のDRは残っている
  await media(10, {
    reservationId: await reservation(10, alice),
    status: 'deleted',
    path: null,
    deletedAt: new Date(base),
  });
  await media(10, { kind: 'broadcast', status: 'available', quality: null, path: null });
  // 11：aliceが残したが、再生できる実体がない
  await media(11, { status: 'deleted', path: null, deletedAt: new Date(base) });
  await keep(11, [alice]);
  // 12：aliceの予約。DRは削除済み、変換済みは残っている
  const r12 = await reservation(12, alice);
  await media(12, {
    reservationId: r12,
    kind: 'broadcast',
    status: 'recorded',
    quality: null,
    path: null,
    deletedAt: new Date(base),
  });
  await media(12, { reservationId: r12 });
  // 13：aliceの予約。変換待ちのみ（再生できない）
  await media(13, { reservationId: await reservation(13, alice), status: 'queued', path: null });
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

describe('録画一覧の条件', () => {
  it('録画一覧に並ぶ番組：自分か共通で残した番組と、自分か共通の予約で録った番組（再生できるもの）', async () => {
    expect(await idsWhere(recordingListProgram(alice))).toEqual([1, 2, 4, 6, 7, 8, 12]);
    expect(await idsWhere(recordingListProgram(bob))).toEqual([2, 3, 5, 6, 7, 8]);
    expect(await idsWhere(recordingListProgram(null))).toEqual([2, 6, 7]);
  });

  it('番組ごとにexistsで聞く書き方と同じ番組を選ぶ（一覧、「残した番組のみ」、「予約で録画した番組のみ」）', async () => {
    for (const userId of [alice, bob, null]) {
      expect(await idsWhere(recordingListProgram(userId))).toEqual(
        await idsWhere(existsList(userId)),
      );
      const [kept] = conditionClauses(defaultProgramFilter({ kept: true }), null, false, userId);
      if (kept === undefined) throw new Error('残した番組の条件がない');
      expect(await idsWhere(kept)).toEqual(await idsWhere(existsKept(userId)));
      const [, reserved] = conditionClauses(
        defaultProgramFilter({ reserved: true }),
        null,
        false,
        userId,
      );
      expect(await idsWhere(reserved)).toEqual(await idsWhere(existsReserved(userId)));
      // 否定しても同じ（inの相手にNULLが混ざらない）
      expect(await idsWhere(sql`not ${kept}`)).toEqual(
        await idsWhere(sql`not ${existsKept(userId)}`),
      );
    }
  });
});
