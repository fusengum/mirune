import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  programMedia,
  programs,
  runMigrations,
  seed,
  storages,
} from '@mirune/shared/db';
import {
  type TestService,
  ensureTestViewer,
  startTestPostgres,
  withRecording,
} from '@mirune/shared/testing';
import type { HomeStatus } from '../../../../lib/home-messages';
import { dismissStatusAlerts } from '../../../../lib/home';

/* 全録の要約のAPI（GET /api/status/summary）：確認済みの異常を除くこと、ユーザーを選んでいなくても返ること（本物のPostgres） */

const holder = vi.hoisted(() => ({
  db: null as unknown as Database,
  userId: null as number | null,
}));
vi.mock('../../../../lib/db', () => ({ getDb: () => holder.db }));
vi.mock('../../../../lib/current-user', () => ({
  getCurrentUser: () => Promise.resolve(holder.userId === null ? null : { id: holder.userId }),
}));

const migrationsFolder = fileURLToPath(
  new URL('../../../../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let me = 0;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 2 });
  const db = handle.db;
  holder.db = db;
  await runMigrations(db, migrationsFolder);
  await seed(db);
  me = (await ensureTestViewer(db)).id;
  holder.userId = me;

  // 全録する局と、変換に失敗した番組（確認して消せる異常）を1つ用意する。
  // 録画中の番組も用意する（録画が止まった扱いは確認して消せない異常で、確認済みの試験に混ざるため）
  const [storage] = await db
    .insert(storages)
    .values({ name: 'sum', kind: 'archive', path: '/srv/mirune/archive/sum' })
    .returning({ id: storages.id });
  const [channel] = await db
    .insert(channels)
    .values({
      networkId: 32736,
      serviceId: 1072,
      mirakcServiceId: 3273601072,
      name: '要約の局',
      type: 'GR',
      channel: '27',
      transportGroup: 'GR27',
      timeshiftEnabled: true,
    })
    .returning({ id: channels.id });
  if (storage === undefined || channel === undefined) throw new Error('準備に失敗した');
  const start = Date.parse('2026-11-02T12:00:00Z');
  await db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id: 1,
      mirakcProgramId: 1,
      channelId: channel.id,
      eventId: 1,
      startAt: new Date(start),
      endAt: new Date(start + 30 * 60_000),
      durationMs: 30 * 60_000,
      name: '失敗の番組',
    });
  const record = {
    mirakcRecorder: 'ch_3273601072',
    mirakcRecordId: 1,
    recordedFrom: new Date(start),
  };
  await db.insert(programMedia).values(
    await withRecording(db, {
      programId: 1,
      kind: 'converted',
      status: 'failed',
      quality: 'standard',
      storageId: storage.id,
      ...record,
    }),
  );
  await db.insert(programMedia).values(
    await withRecording(db, {
      programId: 1,
      kind: 'broadcast',
      status: 'available',
      estimatedOverwriteAt: new Date(start - 86_400_000),
      ...record,
    }),
  );
  await db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id: 2,
      mirakcProgramId: 2,
      channelId: channel.id,
      eventId: 2,
      startAt: new Date(start + 60 * 60_000),
      endAt: new Date(start + 90 * 60_000),
      durationMs: 30 * 60_000,
      name: '録画中の番組',
    });
  await db.insert(programMedia).values(
    await withRecording(db, {
      programId: 2,
      kind: 'broadcast',
      status: 'recording',
      estimatedOverwriteAt: new Date(start + 86_400_000),
      mirakcRecorder: 'ch_3273601072',
      mirakcRecordId: 2,
      recordedFrom: new Date(start),
    }),
  );
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

const summary = async (): Promise<{ response: Response; body: HomeStatus }> => {
  const { GET } = await import('./route');
  const response = await GET();
  return { response, body: (await response.json()) as HomeStatus };
};

describe('GET /api/status/summary', () => {
  it('ユーザーを選んでいなくても200で返し、items がある。異常も出る', async () => {
    holder.userId = null;
    const { response, body } = await summary();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(body.items.length).toBeGreaterThan(0);
    expect(body.alerts.some((t) => t.startsWith('変換に失敗した'))).toBe(true);
  });

  it('確認した異常を除いた要約を返す', async () => {
    holder.userId = me;
    const before = (await summary()).body;
    const keys = before.alertInfo.filter((i) => i.dismissible).map((i) => i.key);
    expect(keys.length).toBeGreaterThan(0);
    await dismissStatusAlerts(holder.db, me, keys);

    const after = (await summary()).body;
    expect(after.alerts.some((t) => t.startsWith('変換に失敗した'))).toBe(false);
    expect(after.alertInfo.some((i) => keys.includes(i.key))).toBe(false);
  });
});
