import { getTableColumns, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestService, startTestPostgres } from '../testing';
import { type DatabaseHandle, createDb } from './client';
import { runMigrationsThrough } from './migration-test-helpers';
import { jobs, keeps, users } from './schema';

/*
 * マイグレーション0076：使用しない列（users.nickname、keeps.user_id、jobs.log_path）と外部キーを削除する。
 * 0075まで当てたDBに、その列を埋めた行（古いバージョンが書いた形）を入れ、0076を当てて確かめる：
 * 列と外部キーがなくなる、行の数と番号は変わらない、schemaの全列の読みと挿入が通る。
 */

/**
 * usersの読みに使う列。0076の時点のschemaにあった列のみ（あとのマイグレーションで足した列、例えば0084の
 * home_genresと0088のauto_open_data_broadcastは、0076までしか当てていないDBにないため）。表から外した列を読まないことは、この列の並びでも確かめられる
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
  await runMigrationsThrough(handle.db, '0075_drop_unused_column_definitions');
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
});

describe('マイグレーション0076', () => {
  it('3列と外部キーを削除し、行は残る', async () => {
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
    const before = await db.execute(sql`
      select (select id from users) as user_id, (select program_id from keeps) as keep_program_id,
        (select id from jobs) as job_id`);

    await runMigrationsThrough(db, '0076_drop_unused_columns');

    const columns = await db.execute(sql`
      select table_name, column_name from information_schema.columns
      where table_schema = 'public' and (table_name, column_name) in
        (('users', 'nickname'), ('keeps', 'user_id'), ('jobs', 'log_path'))`);
    expect(columns).toHaveLength(0);
    const fk = await db.execute(sql`
      select 1 from pg_constraint where conname = 'keeps_user_id_users_id_fk'`);
    expect(fk).toHaveLength(0);

    const after = await db.execute(sql`
      select (select id from users) as user_id, (select program_id from keeps) as keep_program_id,
        (select id from jobs) as job_id`);
    expect(after[0]).toEqual(before[0]);

    expect(await db.select(usersThen).from(users)).toMatchObject([{ displayName: 'あおい' }]);
    expect(await db.select().from(keeps)).toHaveLength(1);
    expect(await db.select().from(jobs)).toHaveLength(1);
    // schemaからの挿入は、あとで足した列も書くため、SQLで同じ形（その列を書かない挿入）を確かめる
    await db.execute(sql`insert into users (login, display_name) values ('viewer:2', 'そら')`);
    await db
      .insert(jobs)
      .values({ kind: 'convert', queue: 'convert', bullmqJobId: 'j2' })
      .returning();
    expect(await db.select(usersThen).from(users)).toHaveLength(2);
    expect(await db.select().from(jobs)).toHaveLength(2);
  });
});
