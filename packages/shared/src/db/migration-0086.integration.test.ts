import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestService, startTestPostgres } from '../testing';
import { type DatabaseHandle, createDb } from './client';
import { runMigrationsThrough } from './migration-test-helpers';

/*
 * マイグレーション0086：setup_tasksの種類に、guardが実行する更新の作業（update-plan・update-apply・update-rollback）を追加する
 * （docs/design/release-update.md §7.5）。0085まで当てたDBに既存の種類の行を入れてから当てる。
 * 確かめること：既存の行が残る、新しい種類の行を作れる、知らない種類は拒否する。
 */

const PREVIOUS = '0085_worker_version';
const LAST = '0086_update_setup_tasks';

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

describe('マイグレーション0086', () => {
  it('既存の行を残し、更新の作業の種類を受け付け、知らない種類は拒否する', async () => {
    const { db } = handle;
    await db.execute(sql`insert into setup_tasks (kind, status) values ('disk-list', 'done')`);

    await runMigrationsThrough(db, LAST);

    const rows = await db.execute(sql`select kind from setup_tasks order by id`);
    expect(rows.map((r) => r.kind)).toEqual(['disk-list']);
    for (const kind of ['update-plan', 'update-apply', 'update-rollback']) {
      await db.execute(sql`insert into setup_tasks (kind) values (${kind})`);
    }
    const count = await db.execute(
      sql`select count(*)::int as n from setup_tasks where kind like 'update-%' and status = 'queued'`,
    );
    expect(count[0]?.n).toBe(3);
    await expect(
      db.execute(sql`insert into setup_tasks (kind) values ('update-wipe')`),
    ).rejects.toThrow();
  });
});
