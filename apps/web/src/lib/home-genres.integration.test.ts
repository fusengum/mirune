import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Database, createDb, runMigrations } from '@mirune/shared/db';
import { type TestService, startTestPostgres, ensureTestViewer } from '@mirune/shared/testing';
import { PUT } from '../app/api/me/home-genres/route';
import { getHomeGenres, setHomeGenres } from './home-genres';

const holder = vi.hoisted((): { db: Database | undefined } => ({ db: undefined }));
vi.mock('./db', () => ({ getDb: () => holder.db }));
// 要求の外で呼ぶので、端末の印（Cookie）はなし。ユーザーが1人なので、その人が今の人になる
vi.mock('next/headers', () => ({ cookies: () => Promise.resolve({ get: () => undefined }) }));

/* ホームのジャンルの設定の読み書き（docs/design/immersive-mode.md §15）。本物のPostgres */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let userId = 0;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  holder.db = db;
  userId = (await ensureTestViewer(db)).id;
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

describe('ホームのジャンルの設定', () => {
  it('既定は自動（null）。行がなくても自動を返す', async () => {
    expect(await getHomeGenres(db, userId)).toBeNull();
    expect(await getHomeGenres(db, 999_999)).toBeNull();
  });

  it('並べる順のまま保存し、nullで自動に戻す', async () => {
    expect(await setHomeGenres(db, userId, [7, 3, 0])).toEqual([7, 3, 0]);
    expect(await getHomeGenres(db, userId)).toEqual([7, 3, 0]);
    expect(await setHomeGenres(db, userId, null)).toBeNull();
  });
});

describe('PUT /api/me/home-genres の本体の検査', () => {
  const put = (body: unknown) =>
    PUT(
      new Request('http://192.0.2.10:8730/api/me/home-genres', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    );

  it.each([[{}], [{ genres: [] }], [{ genres: [12] }], [{ genres: [7, 7] }], ['not json']])(
    '%j は400で、何も書き換えない',
    async (body) => {
      expect((await put(body)).status).toBe(400);
      expect(await getHomeGenres(db, userId)).toBeNull();
    },
  );

  it('保存したあとの値を返す', async () => {
    const response = await put({ genres: [10, 7] });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ genres: [10, 7] });
    const back = await put({ genres: null });
    expect(await back.json()).toEqual({ genres: null });
  });
});
