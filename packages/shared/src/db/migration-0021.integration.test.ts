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
 * マイグレーション0021：0018で既定2のまま埋まった既存のworkersの行の同時実行の数（cm_detect_concurrency）を、
 * 2から1に戻す。0020までを当てた状態で行を作り、0021を当てて確かめる。
 */

const migrationsFolder = fileURLToPath(new URL('./migrations', import.meta.url));
const LAST = '0021_workers_cm_detect_concurrency_reset';

let pg: TestService;
let handle: DatabaseHandle;
let tmp: string;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 2 });
  // 0021とそれより後を除いた写しで0020まで当てる
  tmp = await mkdtemp(join(tmpdir(), 'mirune-migrations-'));
  await cp(migrationsFolder, tmp, { recursive: true });
  const journalPath = join(tmp, 'meta', '_journal.json');
  const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
    entries: { idx: number; tag: string }[];
  };
  // 0021とそれより後（0022以降）を外す。後のものを先に当てると、0021が当たらなくなる（当てたものより前の時刻のため）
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

describe('マイグレーション0021', () => {
  it('同時実行の数が2の行を1に戻し、1・3・4の行は変えない', async () => {
    const values = [2, 1, 3, 4];
    for (const [index, value] of values.entries()) {
      await handle.db.execute(
        sql`INSERT INTO workers (name, roles, flavor, cm_detect_concurrency)
            VALUES (${`machine-${index}`}, ARRAY['encoder'], 'nvidia', ${value})`,
      );
    }
    await runMigrations(handle.db, migrationsFolder);
    const rows = await handle.db.execute<{ name: string; value: number }>(
      sql`SELECT name, cm_detect_concurrency AS value FROM workers ORDER BY name`,
    );
    expect(rows.map((row) => row.value)).toEqual([1, 1, 3, 4]);
  });
});
