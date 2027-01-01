import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestPostgres, type TestService } from '../testing';
import { type DatabaseHandle, createDb } from './client';
/** このMiruneでひとつの行の鍵（マイグレーション0022が作り、0050が消した） */
const HOUSEHOLD_LOGIN = 'household';
import { runMigrations } from './migrate';
import { runMigrationsThrough } from './migration-test-helpers';

/*
 * マイグレーション0022（docs/design/plain-server.md §5）：前の形（Tailscaleの利用者ごとの行、プロキシ用の行）の
 * DBを、このMiruneでひとつの行にまとめる。0021までを当てたDBに前の形のデータを入れてから、残りを当てて確かめる。
 */

const migrationsFolder = fileURLToPath(new URL('./migrations', import.meta.url));

let pg: TestService;
let handle: DatabaseHandle;
let partialFolder: string;

/** lastIdxまでのマイグレーションだけを持つフォルダ */
function migrationsUpTo(lastIdx: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'mirune-migrations-'));
  cpSync(migrationsFolder, dir, { recursive: true });
  const journalPath = join(dir, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as {
    entries: { idx: number }[];
  };
  journal.entries = journal.entries.filter((entry) => entry.idx <= lastIdx);
  writeFileSync(journalPath, JSON.stringify(journal));
  return dir;
}

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 2 });
  partialFolder = migrationsUpTo(21);
  await runMigrations(handle.db, partialFolder);
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
  rmSync(partialFolder, { recursive: true, force: true });
}, 60_000);

const rows = async <T>(query: ReturnType<typeof sql>): Promise<T[]> =>
  (await handle.db.execute(query)) as unknown as T[];

describe('0022 利用者の行をこのMiruneでひとつにまとめる', () => {
  it('最初の管理者の行に、ほかの行の続きからの位置・毎回残す・キーワード・残した人をまとめる', async () => {
    const db = handle.db;
    // 前の形：最初の管理者（Tailscale）、2人目（管理者でない）、プロキシ用の行
    await db.execute(sql`
      insert into users (id, login, display_name, nickname, is_admin, default_resolution, prefer_compatibility, auto_skip_cm)
      overriding system value values
        (1, 'owner@example.com', '本名', 'あだ名', true, '720p', true, true),
        (2, 'member@example.com', '家族の人', null, false, '1080p', false, false),
        (3, 'reverse-proxy@mirune.invalid', '管理者', null, true, '1080p', false, false)`);
    await db.execute(sql`
      insert into storages (id, name, kind, path) overriding system value values (1, 'a', 'archive', '/srv/a')`);
    await db.execute(sql`
      insert into channels (id, network_id, service_id, mirakc_service_id, name, type, channel, transport_group)
      overriding system value values (1, 32736, 1024, 3273601024, '局', 'GR', '27', 'GR/27')`);
    await db.execute(sql`
      insert into programs (id, channel_id, event_id, start_at, end_at, duration_ms, name) values
        (10, 1, 1, '2026-11-01T10:00:00Z', '2026-11-01T10:30:00Z', 1800000, 'A'),
        (11, 1, 2, '2026-11-01T11:00:00Z', '2026-11-01T11:30:00Z', 1800000, 'B'),
        (12, 1, 3, '2026-11-01T12:00:00Z', '2026-11-01T12:30:00Z', 1800000, 'C')`);
    await db.execute(sql`
      insert into series (id, key, name, channel_id, basis) overriding system value values
        (5, 'a', 'A', 1, 'eit_series'), (6, 'b', 'B', 1, 'eit_series')`);
    // 続きからの位置：番組10は両方にあり、2人目のほうが新しい。番組11は2人目のみ
    await db.execute(sql`
      insert into watch_states (user_id, program_id, position_ms, finished, updated_at) values
        (1, 10, 1000, false, '2026-11-01T00:00:00Z'),
        (2, 10, 5000, false, '2026-11-02T00:00:00Z'),
        (2, 11, 7000, true, '2026-11-02T00:00:00Z'),
        (3, 12, 3000, false, '2026-11-03T00:00:00Z'),
        (1, 12, 9000, false, '2026-11-01T00:00:00Z')`);
    await db.execute(sql`
      insert into series_rules (series_id, user_id, always_keep) values (5, 1, false), (5, 2, true), (6, 3, true)`);
    await db.execute(sql`
      insert into user_keywords (user_id, keyword) values (1, 'ニュース'), (2, 'ニュース'), (2, 'アニメ')`);
    await db.execute(sql`insert into keeps (program_id, user_id) values (10, 2), (11, 3), (12, 1)`);

    await runMigrationsThrough(db, '0022_household_user');

    const users = await rows<Record<string, unknown>>(
      sql`select *, id::int as id from users order by users.id`,
    );
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({
      id: 1,
      login: HOUSEHOLD_LOGIN,
      display_name: '家族',
      nickname: null,
      // 再生の既定は最初の管理者の値を引き継ぐ
      default_resolution: '720p',
      prefer_compatibility: true,
      auto_skip_cm: true,
    });
    expect(users[0]).not.toHaveProperty('is_admin');

    const watch = await rows<{ program_id: number; position_ms: number; finished: boolean }>(
      sql`select program_id::int as program_id, position_ms, finished from watch_states where user_id = 1 order by program_id`,
    );
    expect(watch).toEqual([
      { program_id: 10, position_ms: 5000, finished: false },
      { program_id: 11, position_ms: 7000, finished: true },
      { program_id: 12, position_ms: 3000, finished: false },
    ]);
    expect(await rows(sql`select * from watch_states where user_id <> 1`)).toEqual([]);

    expect(
      await rows(
        sql`select series_id::int as series_id, user_id::int as user_id, always_keep from series_rules order by series_id`,
      ),
    ).toEqual([
      { series_id: 5, user_id: 1, always_keep: true },
      { series_id: 6, user_id: 1, always_keep: true },
    ]);
    expect(
      await rows(sql`select user_id::int as user_id, keyword from user_keywords order by keyword`),
    ).toEqual([
      { user_id: 1, keyword: 'アニメ' },
      { user_id: 1, keyword: 'ニュース' },
    ]);
    expect(
      await rows(
        sql`select program_id::int as program_id, user_id::int as user_id from keeps order by program_id`,
      ),
    ).toEqual([
      { program_id: 10, user_id: 1 },
      { program_id: 11, user_id: 1 },
      { program_id: 12, user_id: 1 },
    ]);
  }, 120_000);
});
