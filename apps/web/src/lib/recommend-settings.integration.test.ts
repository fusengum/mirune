import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  type Database,
  createDb,
  readRecommendationSnapshot,
  runMigrations,
  users,
} from '@mirune/shared/db';
import { type TestService, ensureTestViewer, startTestPostgres } from '@mirune/shared/testing';
import { PUT } from '../app/api/me/recommend/route';
import { getRecommendSettings, setRecommendSettings } from './recommend-settings';

const holder = vi.hoisted((): { db: Database | undefined } => ({ db: undefined }));
vi.mock('./db', () => ({ getDb: () => holder.db }));
// 要求の外で呼ぶので、端末の印（Cookie）はなし。ユーザーが1人なので、その人が今の人になる
vi.mock('next/headers', () => ({ cookies: () => Promise.resolve({ get: () => undefined }) }));

/* おすすめの個人設定の読み書き（docs/design/recommendations.md §14.3の10）。本物のPostgres */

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

describe('おすすめの設定', () => {
  it('既定は、毎日のニュースと通販の番組を表示しない（オン）。行がなくても既定を返す', async () => {
    expect(await getRecommendSettings(db, userId)).toEqual({ hideRoutine: true });
    expect(await getRecommendSettings(db, 999_999)).toEqual({ hideRoutine: true });
  });

  it('切り替えると保存し、その人のおすすめの結果を作り直す', async () => {
    expect(await readRecommendationSnapshot(db, userId)).toBeNull();
    expect(await setRecommendSettings(db, userId, { hideRoutine: false })).toEqual({
      hideRoutine: false,
    });
    const [row] = await db
      .select({ hide: users.hideRoutinePrograms })
      .from(users)
      .where(eq(users.id, userId));
    expect(row?.hide).toBe(false);
    expect(await readRecommendationSnapshot(db, userId)).not.toBeNull();
  });

  it('APIは、切り替えを受け付け、間違った本文は400にする', async () => {
    const put = (body: unknown) =>
      PUT(
        new Request('http://localhost/api/me/recommend', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      );
    const ok = await put({ hideRoutine: true });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ hideRoutine: true });
    expect((await put({ hideRoutine: 'yes' })).status).toBe(400);
    expect((await put({ other: true })).status).toBe(400);
  });
});
