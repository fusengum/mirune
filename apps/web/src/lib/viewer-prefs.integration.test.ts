import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Database, createDb, runMigrations, seed, users } from '@mirune/shared/db';
import { type TestService, startTestPostgres } from '@mirune/shared/testing';
import { getCaptionsOn, getGuideView, setCaptionsOn, setGuideView } from './viewer-prefs';

/* ユーザーごとの表示の設定（字幕、番組表の局の範囲と列の幅）。本物のPostgres */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 2 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  await seed(db);
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
});

describe('ユーザーごとの表示の設定', () => {
  it('始めは字幕なし・全録の局のみ・標準。変えた項目だけが変わり、ほかの人には影響しない', async () => {
    const [a, b] = await db
      .insert(users)
      .values([
        { login: 'a@example.com', displayName: 'A' },
        { login: 'b@example.com', displayName: 'B' },
      ])
      .returning();
    const idA = a?.id ?? 0;
    const idB = b?.id ?? 0;
    expect(await getCaptionsOn(db, idA)).toBe(false);
    expect(await getGuideView(db, idA)).toEqual({ scope: 'timeshift', width: 'normal' });

    await setCaptionsOn(db, idA, true);
    await setGuideView(db, idA, { scope: 'all' });
    await setGuideView(db, idA, { width: 'narrow' });
    expect(await getCaptionsOn(db, idA)).toBe(true);
    expect(await getGuideView(db, idA)).toEqual({ scope: 'all', width: 'narrow' });
    expect(await getCaptionsOn(db, idB)).toBe(false);
    expect(await getGuideView(db, idB)).toEqual({ scope: 'timeshift', width: 'normal' });
  });
});
