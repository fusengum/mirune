import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Database, createDb, runMigrations } from '@mirune/shared/db';
import { type TestService, startTestPostgres, ensureTestViewer } from '@mirune/shared/testing';
import { PUT } from '../app/api/me/series-playthrough/route';
import {
  getSeriesPlaythroughSettings,
  setSeriesPlaythroughSettings,
} from './series-playthrough-settings';

const holder = vi.hoisted((): { db: Database | undefined } => ({ db: undefined }));
vi.mock('./db', () => ({ getDb: () => holder.db }));
// 要求の外で呼ぶので、端末の印（Cookie）はなし。ユーザーが1人なので、その人が今の人になる
vi.mock('next/headers', () => ({ cookies: () => Promise.resolve({ get: () => undefined }) }));

/* シリーズの連続再生の設定の読み書き（docs/design/series-playthrough.md §9）。本物のPostgres */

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

describe('シリーズの連続再生の設定', () => {
  it('既定は、自動で再生する：オン、視聴済みの回をとばす：オフ。行がなくても既定を返す', async () => {
    expect(await getSeriesPlaythroughSettings(db, userId)).toEqual({
      autoNext: true,
      skipWatched: false,
    });
    expect(await getSeriesPlaythroughSettings(db, 999_999)).toEqual({
      autoNext: true,
      skipWatched: false,
    });
  });

  it('渡した項目だけ書き換え、もう一方は変えない。空の指定は何も変えない', async () => {
    expect(await setSeriesPlaythroughSettings(db, userId, { skipWatched: true })).toEqual({
      autoNext: true,
      skipWatched: true,
    });
    expect(await setSeriesPlaythroughSettings(db, userId, { autoNext: false })).toEqual({
      autoNext: false,
      skipWatched: true,
    });
    expect(await setSeriesPlaythroughSettings(db, userId, {})).toEqual({
      autoNext: false,
      skipWatched: true,
    });
    await setSeriesPlaythroughSettings(db, userId, { autoNext: true, skipWatched: false });
    expect(await getSeriesPlaythroughSettings(db, userId)).toEqual({
      autoNext: true,
      skipWatched: false,
    });
  });
});

describe('PUT /api/me/series-playthrough の本体の検査', () => {
  const put = (body: unknown) =>
    PUT(
      new Request('http://192.0.2.10:8730/api/me/series-playthrough', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    );

  it.each([[{}], [{ autoNext: 'yes' }], [{ other: true }], ['not json']])(
    '%j は400で、何も書き換えない',
    async (body) => {
      expect((await put(body)).status).toBe(400);
      expect(await getSeriesPlaythroughSettings(db, userId)).toEqual({
        autoNext: true,
        skipWatched: false,
      });
    },
  );

  it('渡した項目だけ書き換え、書いたあとの値を返す', async () => {
    const response = await put({ skipWatched: true });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ autoNext: true, skipWatched: true });
    await setSeriesPlaythroughSettings(db, userId, { skipWatched: false });
  });
});
