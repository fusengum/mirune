import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Database, createDb, runMigrations, seed, settings } from '@mirune/shared/db';
import { type TestService, startTestPostgres } from '@mirune/shared/testing';
import { GET, PUT } from '../app/api/settings/cm-skip/genres/route';
import { cmGenreChoices } from './settings-cm-genres';

/*
 * CM解析するジャンルの設定の保存（/api/settings/cm-skip/genres。docs/design/cm-detection.md §4.23）。
 * routeの関数を、本物のPostgres（testcontainers）で呼んで確かめる。
 */

const holder = vi.hoisted((): { db: Database | undefined; reconcile: number } => ({
  db: undefined,
  reconcile: 0,
}));
vi.mock('./db', () => ({ getDb: () => holder.db }));
vi.mock('./signals', () => ({
  signalReconcile: () => {
    holder.reconcile += 1;
  },
}));

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  holder.db = db;
  await runMigrations(db, migrationsFolder);
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

beforeEach(async () => {
  await db.delete(settings);
  await seed(db);
  holder.reconcile = 0;
});

const put = (body: unknown): Promise<Response> =>
  PUT(
    new Request('http://localhost/api/settings/cm-skip/genres', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );

const stored = async (): Promise<unknown> =>
  (await db.select().from(settings).where(eq(settings.key, 'cm.genres')))[0]?.value;

describe('CM解析するジャンルの設定', () => {
  it('初期値は、ドラマ・バラエティ・映画・アニメ・特撮のみ', async () => {
    expect(await stored()).toEqual([3, 5, 6, 7]);
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ genres: [3, 5, 6, 7], commonGenres: [3, 5, 6, 7] });
  });

  it('設定の行がなくても、既定を返す', async () => {
    await db.delete(settings).where(eq(settings.key, 'cm.genres'));
    expect(await (await GET()).json()).toMatchObject({ genres: [3, 5, 6, 7] });
  });

  it('値の形が違えば（手で書き換えられたとき）既定を返す', async () => {
    await db.update(settings).set({ value: 'bad' }).where(eq(settings.key, 'cm.genres'));
    expect(await (await GET()).json()).toMatchObject({ genres: [3, 5, 6, 7] });
  });

  it('保存：重なりを除いて小さい順に書き、突き合わせの合図を出す', async () => {
    const response = await put({ genres: [7, 3, 3, 0, 15] });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ saved: true, genres: [0, 3, 7, 15] });
    expect(await stored()).toEqual([0, 3, 7, 15]);
    expect(await (await GET()).json()).toMatchObject({ genres: [0, 3, 7, 15] });
    expect(holder.reconcile).toBe(1);
  });

  it('すべて外しても保存できる（どの番組もCM解析しない）', async () => {
    const response = await put({ genres: [] });
    expect(response.status).toBe(200);
    expect(await stored()).toEqual([]);
    expect(await (await GET()).json()).toMatchObject({ genres: [] });
  });

  it('選べない番号・形の違う入力は400で、何も書かず合図も出さない', async () => {
    for (const body of [
      { genres: [3, 12] },
      { genres: [14] },
      { genres: [-1] },
      { genres: [1.5] },
      { genres: ['3'] },
      { genres: Array.from({ length: 14 }, () => 3) },
      { genres: 3 },
      {},
      'not json',
    ]) {
      const response = await put(body);
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    expect(await stored()).toEqual([3, 5, 6, 7]);
    expect(holder.reconcile).toBe(0);
  });

  it('画面の選択肢は大分類の13件で、番組表・ルールと同じ名前', () => {
    expect(cmGenreChoices().map((c) => [c.lv1, c.name])).toEqual([
      [0, 'ニュース・報道'],
      [1, 'スポーツ'],
      [2, '情報・ワイドショー'],
      [3, 'ドラマ'],
      [4, '音楽'],
      [5, 'バラエティ'],
      [6, '映画'],
      [7, 'アニメ・特撮'],
      [8, 'ドキュメンタリー・教養'],
      [9, '劇場・公演'],
      [10, '趣味・教育'],
      [11, '福祉'],
      [15, 'その他'],
    ]);
  });
});
