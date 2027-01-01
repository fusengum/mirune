import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestService, startTestPostgres } from '../testing';
import { type DatabaseHandle, createDb } from './client';
import { runMigrationsThrough } from './migration-test-helpers';

/*
 * マイグレーション0085：workersに、ワーカーのバージョンの列（null可）を追加する（docs/design/release-update.md §3.4）。
 * 確かめること：既存の行はnullで残り、バージョンを書かない古いworkerの挿入もできる。
 */

const PREVIOUS = '0084_home_genres';
const LAST = '0085_worker_version';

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

describe('マイグレーション0085', () => {
  it('既存の行のバージョンはnullで、列を指定しない挿入もできる', async () => {
    const { db } = handle;
    const insert = (name: string) =>
      db.execute(
        sql`insert into workers (name, roles, flavor) values (${name}, '{coordinator}', 'cpu')`,
      );
    await insert('old');

    await runMigrationsThrough(db, LAST);
    await insert('older-worker');

    const rows = await db.execute(sql`select name, version from workers order by id`);
    expect(rows.map((r) => [r.name, r.version])).toEqual([
      ['old', null],
      ['older-worker', null],
    ]);
  });
});
