import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Database, createDb, createViewer, runMigrations, users } from '@mirune/shared/db';
import { type TestService, ensureTestViewer, startTestPostgres } from '@mirune/shared/testing';
import { eq } from 'drizzle-orm';
import {
  addSavedSearch,
  listSavedSearches,
  removeSavedSearch,
  renameSavedSearch,
  reorderSavedSearches,
} from './saved-searches';

/*
 * よく検索する条件（user_saved_searches）を本物のPostgresで確かめる：20件まで、同じ条件は1つ、
 * 自分の分のみ（ほかのユーザーの番号はnot_found）、並べ替え、ユーザーの削除で消えること。
 */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let me: number;
let other: number;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 2 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  me = (await ensureTestViewer(db)).id;
  const created = await createViewer(db, { name: 'そら', color: 'green', pinHash: null });
  if (!created.ok) throw new Error(created.error);
  other = created.viewer.id;
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

describe('よく検索する条件', () => {
  it('20件まで追加でき、21件目はlimit。同じ条件はduplicate、空の条件はinvalid', async () => {
    for (let i = 0; i < 20; i += 1) {
      const result = await addSavedSearch(db, me, `条件${i}`, `q=${i}`);
      expect(result.status).toBe('ok');
    }
    expect(await addSavedSearch(db, me, '多すぎ', 'q=x')).toEqual({
      status: 'error',
      error: 'limit',
    });
    expect((await listSavedSearches(db, me)).map((s) => s.name)[0]).toBe('条件0');

    await removeSavedSearch(db, me, (await listSavedSearches(db, me))[19]!.id);
    expect(await addSavedSearch(db, me, '同じ', 'q=0')).toEqual({
      status: 'error',
      error: 'duplicate',
    });
    expect(await addSavedSearch(db, me, '空', '')).toEqual({ status: 'error', error: 'invalid' });
  });

  it('ほかのユーザーの番号の名前の変更・削除はnot_found、ほかのユーザーの一覧に出ない', async () => {
    const mine = (await listSavedSearches(db, me))[0]!;
    expect(await renameSavedSearch(db, other, mine.id, '乗っ取り')).toEqual({
      status: 'error',
      error: 'not_found',
    });
    expect(await removeSavedSearch(db, other, mine.id)).toEqual({
      status: 'error',
      error: 'not_found',
    });
    expect(await listSavedSearches(db, other)).toEqual([]);
    expect((await listSavedSearches(db, me))[0]!.name).toBe(mine.name);
    // 同じ条件でも、ユーザーがちがえば保存できる
    expect((await addSavedSearch(db, other, 'そらの', mine.query)).status).toBe('ok');
  });

  it('名前を変え、並べ替えると、その順で返す。過不足のある並びはinvalid', async () => {
    const before = await listSavedSearches(db, me);
    const renamed = await renameSavedSearch(db, me, before[0]!.id, '  アニメ  ');
    expect(renamed).toMatchObject({ status: 'ok', saved: { name: 'アニメ' } });

    const reversed = [...before].reverse().map((s) => s.id);
    expect(await reorderSavedSearches(db, me, reversed)).toEqual({ status: 'ok' });
    expect((await listSavedSearches(db, me)).map((s) => s.id)).toEqual(reversed);
    expect(await reorderSavedSearches(db, me, reversed.slice(1))).toEqual({
      status: 'error',
      error: 'invalid',
    });
  });

  it('ユーザーを消すと、そのユーザーのよく検索する条件も消える', async () => {
    await db.delete(users).where(eq(users.id, other));
    expect(await listSavedSearches(db, other)).toEqual([]);
  });
});
