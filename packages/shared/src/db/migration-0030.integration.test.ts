import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestService, startTestPostgres } from '../testing';
import { type DatabaseHandle, createDb } from './client';
import { runMigrations } from './migrate';

/*
 * マイグレーション0030：チューナーの用途の決め方（tuners.role_mode）。すでに使っている環境（全録用のチューナー、
 * 全録する局、全録の設定の版のどれかがある）には手動（manual）を入れ、新しい環境には何も入れない（既定の自動になる）。
 * 0029までを当てた状態で行を作り、0030を当てて確かめる。
 */

const migrationsFolder = fileURLToPath(new URL('./migrations', import.meta.url));
const LAST = '0030_tuner_role_mode';

let pg: TestService;
let handle: DatabaseHandle;
let tmp: string;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 2 });
  // 0030を除いた写しで0029まで当てる
  tmp = await mkdtemp(join(tmpdir(), 'mirune-migrations-'));
  await cp(migrationsFolder, tmp, { recursive: true });
  const journalPath = join(tmp, 'meta', '_journal.json');
  const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
    entries: { idx: number; tag: string }[];
  };
  // 0030を外す
  const lastIdx =
    journal.entries.find((entry) => entry.tag === LAST)?.idx ?? Number.POSITIVE_INFINITY;
  const dropped = journal.entries.filter((entry) => entry.idx >= lastIdx).map((entry) => entry.tag);
  journal.entries = journal.entries.filter((entry) => entry.idx < lastIdx);
  await writeFile(journalPath, JSON.stringify(journal));
  for (const tag of dropped) await rm(join(tmp, `${tag}.sql`));
  await runMigrations(handle.db, tmp);
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
  await rm(tmp, { recursive: true, force: true });
});

describe('マイグレーション0030', () => {
  const roleMode = async () =>
    (
      await handle.db.execute<{ value: string }>(
        sql`SELECT value FROM settings WHERE key = 'tuners.role_mode'`,
      )
    ).map((row) => row.value);

  it('何もない環境には入れず、全録用のチューナーがある環境には手動を入れる', async () => {
    // 何もない環境では行を入れない
    await runMigrations(handle.db, migrationsFolder);
    expect(await roleMode()).toEqual([]);
    // 全録用のチューナーがある環境（0030をもう一度当てる代わりに、同じSQLを流す）
    const sqlText = await readFile(join(migrationsFolder, `${LAST}.sql`), 'utf8');
    await handle.db.execute(sql`INSERT INTO tuner_hosts (name, kind) VALUES ('h', 'local')`);
    await handle.db.execute(
      sql`INSERT INTO tuners (host_id, name, band, role, command, sort_order)
          SELECT id, 't1', 'gr', 'timeshift', 'x', 1 FROM tuner_hosts LIMIT 1`,
    );
    for (const statement of sqlText.split('--> statement-breakpoint')) {
      if (statement.trim() !== '') await handle.db.execute(sql.raw(statement));
    }
    expect(await roleMode()).toEqual(['manual']);
  });
});
