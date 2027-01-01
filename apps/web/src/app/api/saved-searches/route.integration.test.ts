import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Database, createDb, createViewer, runMigrations } from '@mirune/shared/db';
import { type TestService, startTestPostgres, ensureTestViewer } from '@mirune/shared/testing';

/*
 * よく検索する条件のAPI（POST・PUT /api/saved-searches、PATCH・DELETE /api/saved-searches/[id]）を、本物のPostgresで確かめる：
 * 状態のコード（201・204・200・400・401・404）と、ほかのユーザーの番号は404になること。
 */

const holder = vi.hoisted(() => ({
  db: null as unknown as Database,
  userId: null as number | null,
}));
vi.mock('../../../lib/db', () => ({ getDb: () => holder.db }));
vi.mock('../../../lib/current-user', () => ({
  getCurrentUser: () => Promise.resolve(holder.userId === null ? null : { id: holder.userId }),
}));

const migrationsFolder = fileURLToPath(
  new URL('../../../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let me = 0;
let other = 0;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 2 });
  holder.db = handle.db;
  await runMigrations(handle.db, migrationsFolder);
  me = (await ensureTestViewer(handle.db)).id;
  const created = await createViewer(handle.db, { name: 'そら', color: 'green', pinHash: null });
  if (!created.ok) throw new Error(created.error);
  other = created.viewer.id;
  holder.userId = me;
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

const request = (method: string, body: unknown) =>
  new Request('http://localhost/api/saved-searches', {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const context = (value: string) => ({ params: Promise.resolve({ id: value }) });

describe('/api/saved-searches', () => {
  it('追加は201、同じ条件・空の条件・空の名前は400。名前の変更は200、並べ替えは204、削除は204', async () => {
    const { POST, PUT } = await import('./route');
    const { PATCH, DELETE } = await import('./[id]/route');

    const created = await POST(request('POST', { name: 'アニメ', query: 'q=アニメ' }));
    expect(created.status).toBe(201);
    const first = (await created.json()) as { id: number; name: string; query: string };
    expect(first).toMatchObject({ name: 'アニメ', query: 'q=アニメ' });
    const second = (await (await POST(request('POST', { name: '旅', query: 'q=旅' }))).json()) as {
      id: number;
    };

    expect(await (await POST(request('POST', { name: '同じ', query: 'q=アニメ' }))).json()).toEqual(
      { error: 'duplicate' },
    );
    expect((await POST(request('POST', { name: 'x', query: '' }))).status).toBe(400);
    expect((await POST(request('POST', { name: ' ', query: 'q=y' }))).status).toBe(400);
    expect((await POST(request('POST', {}))).status).toBe(400);

    const renamed = await PATCH(
      request('PATCH', { name: 'アニメ全部' }),
      context(String(first.id)),
    );
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toMatchObject({ id: first.id, name: 'アニメ全部' });
    expect((await PATCH(request('PATCH', { name: 'x' }), context('abc'))).status).toBe(400);

    expect((await PUT(request('PUT', { ids: [second.id, first.id] }))).status).toBe(204);
    expect((await PUT(request('PUT', { ids: [second.id] }))).status).toBe(400);
    expect((await PUT(request('PUT', { ids: 'x' }))).status).toBe(400);

    expect((await DELETE(request('DELETE', {}), context(String(second.id)))).status).toBe(204);
    expect((await DELETE(request('DELETE', {}), context(String(second.id)))).status).toBe(404);
  });

  it('ほかのユーザーの番号は404、ユーザーを選んでいなければ401', async () => {
    const { POST } = await import('./route');
    const { PATCH, DELETE } = await import('./[id]/route');
    const mine = (await (
      await POST(request('POST', { name: '自分の', query: 'q=自分' }))
    ).json()) as {
      id: number;
    };

    holder.userId = other;
    expect((await PATCH(request('PATCH', { name: 'x' }), context(String(mine.id)))).status).toBe(
      404,
    );
    expect((await DELETE(request('DELETE', {}), context(String(mine.id)))).status).toBe(404);

    holder.userId = null;
    expect((await POST(request('POST', { name: 'x', query: 'q=x' }))).status).toBe(401);
    holder.userId = me;
  });
});
