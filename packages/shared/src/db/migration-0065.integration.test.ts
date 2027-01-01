import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestService, startTestPostgres } from '../testing';
import { type DatabaseHandle, createDb } from './client';
import { runMigrationsThrough } from './migration-test-helpers';

/*
 * マイグレーション0065：再生の記録とスキに、その時点の番組の特徴を写す（番組の行が消えても学習を続けるため）。
 * 0064まで当てたDBに、番組・再生の記録・スキを入れてから当てる。
 * 確かめること：既存の行に特徴が埋まる、番組への参照が外れて番組の行を消しても記録が残る、新しい行はトリガーが写す。
 */

const PREVIOUS = '0064_pg_stat_statements';
const LAST = '0065_program_snapshot';

let pg: TestService;
let handle: DatabaseHandle;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 2 });
  await runMigrationsThrough(handle.db, PREVIOUS);
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
});

describe('マイグレーション0065', () => {
  it('既存の行に特徴を写し、番組の行を消しても記録が残り、新しい行はトリガーが写す', async () => {
    const { db } = handle;
    await db.execute(sql`
      insert into channels (network_id, service_id, mirakc_service_id, name, type, channel, transport_group)
      values (32738, 1040, 3273801040, '局', 'GR', '25', 'GR25')`);
    await db.execute(sql`insert into users (login, display_name) values ('viewer:a', 'はるか')`);
    for (const id of [1, 2]) {
      await db.execute(sql`
        insert into programs (id, mirakc_program_id, channel_id, event_id, start_at, end_at, duration_ms, name, extended)
        overriding system value
        select ${id}, ${id}, c.id, ${id}, now(), now() + interval '1 hour', 3600000, ${`番組${id}`},
          '[{"heading":"出演者","body":"あおい"}]'::jsonb
        from channels c`);
    }
    await db.execute(sql`
      insert into watch_events (user_id, program_id, entry, ending)
      select u.id, 1, 'home', 'completed' from users u`);
    await db.execute(sql`
      insert into program_likes (user_id, program_id) select u.id, 1 from users u`);

    await runMigrationsThrough(db, LAST);

    const before = await db.execute(sql`
      select e.program_snapshot as e, l.program_snapshot as l
      from watch_events e, program_likes l`);
    expect(before[0]?.e).toMatchObject({ name: '番組1', durationMs: 3_600_000, seriesId: null });
    expect(before[0]?.l).toMatchObject({ name: '番組1' });
    expect((before[0]?.e as { extended: unknown }).extended).toEqual([
      { heading: '出演者', body: 'あおい' },
    ]);

    // 新しい行は、挿入のときに写す
    await db.execute(sql`
      insert into watch_events (user_id, program_id, entry, ending)
      select u.id, 2, 'home', 'partial' from users u`);
    // 番組の行を消しても、記録は残る
    await db.execute(sql`delete from programs`);
    const rows = await db.execute(sql`
      select program_id, program_snapshot->>'name' as name from watch_events order by program_id`);
    expect(rows.map((r) => [Number(r.program_id), r.name])).toEqual([
      [1, '番組1'],
      [2, '番組2'],
    ]);
    expect(await db.execute(sql`select 1 from program_likes`)).toHaveLength(1);
  });
});
