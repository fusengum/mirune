import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Database, createDb, runMigrations, userKeywords } from '@mirune/shared/db';
import { type TestService, startTestPostgres, ensureTestViewer } from '@mirune/shared/testing';

/*
 * 「気になるキーワード」のAPI（POST /api/keywords、PATCH・DELETE /api/keywords/[id]）を、本物のPostgresで確かめる：
 * 状態のコード（201・200・400・404）と、失敗のコードが画面の言葉（keywordMessages）に対応していること。
 */

const holder = vi.hoisted(() => ({ db: null as unknown as Database, userId: 0 }));
vi.mock('../../../lib/db', () => ({ getDb: () => holder.db }));
vi.mock('../../../lib/current-user', () => ({
  getCurrentUser: () => Promise.resolve({ id: holder.userId }),
}));

const migrationsFolder = fileURLToPath(
  new URL('../../../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 2 });
  holder.db = handle.db;
  await runMigrations(handle.db, migrationsFolder);
  holder.userId = (await ensureTestViewer(handle.db)).id;
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

const post = (body: unknown) =>
  new Request('http://localhost/api/keywords', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('/api/keywords', () => {
  it('追加は201、同じキーワードと空は400。変更は200、ないものは404。削除は何度でも200', async () => {
    const { POST } = await import('./route');
    const { PATCH, DELETE } = await import('./[id]/route');

    const created = await POST(post({ keyword: 'ラーメン' }));
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: number; keyword: string };

    const duplicate = await POST(post({ keyword: 'ラーメン' }));
    expect(duplicate.status).toBe(400);
    expect(await duplicate.json()).toEqual({ error: 'duplicate' });
    const empty = await POST(post({ keyword: ' ' }));
    expect(await empty.json()).toEqual({ error: 'empty' });
    expect((await POST(post({}))).status).toBe(400);

    const context = (value: string) => ({ params: Promise.resolve({ id: value }) });
    const patched = await PATCH(post({ keyword: '温泉' }), context(String(id)));
    expect(patched.status).toBe(200);
    expect(await patched.json()).toEqual({ id, keyword: '温泉' });
    expect((await PATCH(post({ keyword: 'x' }), context('999999'))).status).toBe(404);
    expect((await PATCH(post({ keyword: 'x' }), context('abc'))).status).toBe(400);

    expect((await DELETE(post({}), context(String(id)))).status).toBe(200);
    expect((await DELETE(post({}), context(String(id)))).status).toBe(200);
    expect(await handle.db.select().from(userKeywords)).toHaveLength(0);
  });
});
