import { eq, getTableColumns, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestService, startTestPostgres } from '../testing';
import { type DatabaseHandle, createDb } from './client';
import { runMigrationsThrough } from './migration-test-helpers';
import { jobs, keeps, programs, users } from './schema';

/*
 * マイグレーション0075：使用しない列（users.nickname、keeps.user_id、jobs.log_path）の定義をschemaから外した、DBは変えない空の移行。
 * 0074まで当てたDBに、その列を埋めた行（ひとつ前のバージョンが書いた形）を入れ、0075を当てて確かめる：
 * 行と列はDBに残る、schemaの全列を読む書き方（引数なしのselect、returning）と、その列を書かない挿入が通る。
 */

/**
 * usersの読みに使う列。0075の時点のschemaにあった列のみ（あとのマイグレーションで足した列、例えば0084の
 * home_genresと0088のauto_open_data_broadcastは、0075までしか当てていないDBにないため）。表から外した列を読まないことは、この列の並びでも確かめられる
 */
const usersThen = Object.fromEntries(
  Object.entries(getTableColumns(users)).filter(
    ([key]) => key !== 'homeGenres' && key !== 'autoOpenDataBroadcast',
  ),
);

let pg: TestService;
let handle: DatabaseHandle;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 2 });
  await runMigrationsThrough(handle.db, '0074_status_and_recommendation_log_indexes');
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
});

describe('マイグレーション0075', () => {
  it('列はDBに残り、schemaの全列の読みと、その列を書かない挿入が通る', async () => {
    const { db } = handle;
    await db.execute(sql`
      insert into users (login, display_name, nickname) values ('viewer:1', 'あおい', 'あだ名')`);
    await db.execute(sql`
      insert into channels (network_id, service_id, mirakc_service_id, name, type, channel, transport_group)
      values (32738, 1040, 3273801040, '局', 'GR', '25', 'GR25')`);
    await db.execute(sql`
      insert into programs (mirakc_program_id, channel_id, event_id, start_at, end_at, duration_ms, name)
      select n, c.id, n, now(), now() + interval '1 hour', 3600000, '番組' from channels c, generate_series(1, 2) n`);
    await db.execute(sql`
      insert into keeps (program_id, user_id) select p.id, u.id from programs p, users u where p.event_id = 1`);
    await db.execute(sql`
      insert into jobs (kind, queue, bullmq_job_id, log_path) values ('convert', 'convert', 'j1', '/var/log/j1')`);

    await runMigrationsThrough(db, '0075_drop_unused_column_definitions');

    const old = await db.execute(sql`
      select (select nickname from users) as nickname, (select user_id is not null from keeps) as user_id,
        (select log_path from jobs) as log_path`);
    expect(old[0]).toEqual({ nickname: 'あだ名', user_id: true, log_path: '/var/log/j1' });

    expect(await db.select(usersThen).from(users)).toMatchObject([{ displayName: 'あおい' }]);
    expect(await db.select().from(keeps)).toHaveLength(1);
    expect(await db.select().from(jobs)).toHaveLength(1);
    const [program] = await db
      .select({ id: programs.id })
      .from(programs)
      .where(eq(programs.eventId, 2));
    // schemaからの挿入は、あとで足した列も書くため、SQLで同じ形（その列を書かない挿入）を確かめる
    await db.execute(sql`insert into users (login, display_name) values ('viewer:2', 'そら')`);
    await db
      .insert(keeps)
      .values({ programId: program?.id ?? 0 })
      .returning();
    await db
      .insert(jobs)
      .values({ kind: 'convert', queue: 'convert', bullmqJobId: 'j2' })
      .returning();
    const added = await db.execute(sql`
      select (select nickname from users where login = 'viewer:2') as nickname,
        (select user_id from keeps where program_id = ${program?.id ?? 0}) as user_id,
        (select log_path from jobs where bullmq_job_id = 'j2') as log_path`);
    expect(added[0]).toEqual({ nickname: null, user_id: null, log_path: null });
  });
});
