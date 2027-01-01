import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestService, startTestPostgres } from '../testing';
import { type DatabaseHandle, createDb } from './client';
import { runMigrationsThrough } from './migration-test-helpers';

/*
 * マイグレーション0063：ユーザーの役割（docs/design/users.md §20.5）。0062まで当てたDBに、ユーザーを3人入れてから当てる。
 * 確かめること：列が入り既定は標準ユーザー、番号が最小（いちばん古い）の1人だけが管理者になる、
 * 行が0件でも通る、役割の値の制約（admin・standard以外は入らない）。
 */

const PREVIOUS = '0062_status_alert_dismissed';
const LAST = '0063_user_role';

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

describe('マイグレーション0063', () => {
  it('いちばん古いユーザーを管理者にし、ほかは標準ユーザーのまま。役割の値は制約で守る', async () => {
    const { db } = handle;
    await db.execute(sql`delete from users`);
    for (const [login, name] of [
      ['viewer:a', 'はるか'],
      ['viewer:b', 'そら'],
      ['viewer:c', 'あおい'],
    ] as const) {
      await db.execute(sql`insert into users (login, display_name) values (${login}, ${name})`);
    }
    await runMigrationsThrough(db, LAST);
    const rows = await db.execute(sql`select display_name, role from users order by id`);
    expect(rows.map((r) => [r.display_name, r.role])).toEqual([
      ['はるか', 'admin'],
      ['そら', 'standard'],
      ['あおい', 'standard'],
    ]);
    await expect(
      db.execute(
        sql`insert into users (login, display_name, role) values ('viewer:d', 'x', 'owner')`,
      ),
    ).rejects.toThrow();
  });
});
