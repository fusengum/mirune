import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestService, startTestPostgres } from '../testing';
import { type DatabaseHandle, createDb } from './client';
import { runMigrationsThrough } from './migration-test-helpers';

/*
 * マイグレーション0067：programsの書き込みのWALを減らす。
 * 確かめること：検索用の文字列が、番組名・説明・詳しい内容のどれが変わっても作り直される（変わらなければそのまま）、
 * fillfactorが設定される、外部キーの子側のインデックスが張られる。
 */

let pg: TestService;
let handle: DatabaseHandle;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 2 });
  await runMigrationsThrough(handle.db, '0067_programs_write_wal');
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
});

describe('マイグレーション0067', () => {
  it('検索用の文字列は、元の値が変わったときだけ作り直される', async () => {
    const { db } = handle;
    await db.execute(sql`
      insert into channels (network_id, service_id, mirakc_service_id, name, type, channel, transport_group)
      values (32738, 1040, 3273801040, '局', 'GR', '25', 'GR25')`);
    await db.execute(sql`
      insert into programs (mirakc_program_id, channel_id, event_id, start_at, end_at, duration_ms, name, description, extended)
      select 1, c.id, 1, now(), now() + interval '1 hour', 3600000, 'Ａ番組', '説明', '[{"heading":"出演者","body":"あおい"}]'::jsonb
      from channels c`);
    const search = async (): Promise<string> =>
      String((await db.execute(sql`select search_text from programs`))[0]?.search_text);

    expect(await search()).toBe('a番組\n説明\n出演者 あおい');

    // 同じ値の書き直しでは変わらない
    await db.execute(sql`update programs set name = 'Ａ番組', description = '説明'`);
    expect(await search()).toBe('a番組\n説明\n出演者 あおい');

    await db.execute(sql`update programs set name = 'Ｂ番組'`);
    expect(await search()).toBe('b番組\n説明\n出演者 あおい');
    await db.execute(sql`update programs set description = '別の説明'`);
    expect(await search()).toBe('b番組\n別の説明\n出演者 あおい');
    await db.execute(
      sql`update programs set extended = '[{"heading":"出演者","body":"みどり"}]'::jsonb`,
    );
    expect(await search()).toBe('b番組\n別の説明\n出演者 みどり');
  });

  it('fillfactorと、外部キーの子側のインデックス', async () => {
    const { db } = handle;
    const opts = await db.execute(sql`select reloptions from pg_class where relname = 'programs'`);
    expect(opts[0]?.reloptions).toEqual(['fillfactor=85']);
    const idx = await db.execute(sql`
      select indexname from pg_indexes
      where indexname in ('jobs_program_id_idx', 'watch_states_program_id_idx', 'captures_media_id_idx',
        'recording_telops_source_media_id_idx')`);
    expect(idx).toHaveLength(4);
  });
});
