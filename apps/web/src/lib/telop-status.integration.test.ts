import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  programMedia,
  programs,
  recordingTelops,
  runMigrations,
  seed,
  settings,
  storages,
  workers,
  writeSetting,
} from '@mirune/shared/db';
import { createRedisConnection, redisKeys } from '@mirune/shared/queue';
import {
  type TestService,
  createRecording,
  startTestPostgres,
  startTestRedis,
} from '@mirune/shared/testing';
import { GET as getSettings, PUT as putSettings } from '../app/api/settings/telops/route';
import { POST as postRetry } from '../app/api/settings/telops/retry/route';
import { loadTelopLine, loadTelopStatus } from './telop-status';

/*
 * 設定「テロップの読み取り」の状況と設定のAPI（docs/design/transcript-search.md §8.6）：本物のPostgresとRedis。
 * 状態の鍵と待ちの数はRedis、読み取り済みの数と失敗した番組と待ちの順はDBから読む。
 */

const holder = vi.hoisted((): { db: Database | undefined; redis: unknown; reconcile: number } => ({
  db: undefined,
  redis: undefined,
  reconcile: 0,
}));
vi.mock('./db', () => ({ getDb: () => holder.db }));
vi.mock('./signals', () => ({
  signalReconcile: () => {
    holder.reconcile += 1;
  },
  webRedis: () => holder.redis,
}));

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);
// 日本時間の2026-12-01 12:00
const NOW = new Date('2026-12-01T03:00:00Z');
const HOUR = 3_600_000;
const VARIETY = [{ lv1: 5, lv2: 0 }];
const DRAMA = [{ lv1: 3, lv2: 0 }];

let pg: TestService;
let redisService: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let redis: ReturnType<typeof createRedisConnection>;
let channelId = 0;
let storageId = 0;

beforeAll(async () => {
  pg = await startTestPostgres();
  redisService = await startTestRedis();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  holder.db = db;
  redis = createRedisConnection(redisService.url);
  holder.redis = redis;
  await runMigrations(db, migrationsFolder);
}, 240_000);

afterAll(async () => {
  await redis.quit();
  await handle.close();
  await redisService.stop();
  await pg.stop();
}, 60_000);

beforeEach(async () => {
  await redis.flushdb();
  await db.delete(recordingTelops);
  await db.delete(programMedia);
  await db.delete(settings);
  await db.delete(workers);
  await seed(db);
  holder.reconcile = 0;
  if (channelId === 0) {
    const [row] = await db
      .insert(channels)
      .values({
        networkId: 32736,
        serviceId: 1024,
        mirakcServiceId: 3273601024,
        name: 'こだまテレビ',
        type: 'GR',
        channel: '25',
        transportGroup: 'GR25',
        timeshiftEnabled: true,
        sortOrder: 1,
      })
      .returning({ id: channels.id });
    channelId = row?.id ?? 0;
    const [storage] = await db
      .insert(storages)
      .values({ name: 'archive', kind: 'archive', path: '/srv/mirune/archive/main' })
      .returning({ id: storages.id });
    storageId = storage?.id ?? 0;
  }
});

const telopKey = (name: string, value: object) =>
  redis.set(
    redisKeys.workerTelop(name),
    JSON.stringify({ state: 'ready', provider: 'cuda', at: NOW.getTime(), ...value }),
    'EX',
    60,
  );

/** 録画を作り、読める実体（変換済み）と、テロップの行（なければ待ちの候補）を付ける */
async function addRecording(
  over: {
    hoursAgo?: number;
    genres?: { lv1: number; lv2: number }[];
    telop?: 'queued' | 'done' | 'none' | 'failed';
    lineCount?: number;
    updatedAt?: Date;
    durationMs?: number;
    error?: string;
  } = {},
) {
  const { recordingId, programId } = await createRecording(db, {
    channelId,
    startAt: new Date(NOW.getTime() - (over.hoursAgo ?? 1) * HOUR),
  });
  await db
    .update(programs)
    .set({ genres: over.genres ?? VARIETY })
    .where(eq(programs.id, programId));
  const [media] = await db
    .insert(programMedia)
    .values({
      programId,
      recordingId,
      kind: 'converted',
      status: 'ready',
      quality: 'standard',
      storageId,
      path: `/srv/mirune/archive/main/${recordingId}.ts`,
      sizeBytes: 1_000,
      durationMs: 1_800_000,
    })
    .returning({ id: programMedia.id });
  if (over.telop !== undefined) {
    await db.insert(recordingTelops).values({
      recordingId,
      status: over.telop,
      methodVersion: 1,
      sourceMediaId: media?.id ?? null,
      lineCount: over.lineCount ?? 0,
      durationMs: over.durationMs ?? 1_800_000,
      error: over.error ?? null,
      ...(over.updatedAt === undefined ? {} : { updatedAt: over.updatedAt }),
    });
  }
  return { recordingId, mediaId: media?.id ?? 0 };
}

describe('状況の読み出し', () => {
  it('鍵がなければworkersは空、設定は既定（オン、情報・バラエティ・ドキュメンタリー）', async () => {
    const status = await loadTelopStatus(db, redis, NOW);
    expect(status).toMatchObject({
      readable: true,
      workers: [],
      backlog: null,
      settings: { enabled: true, genres: [2, 5, 8] },
    });
  });

  it('鍵の中身（止める理由、失敗の種類）、待ちの数、今の番組（DBから）を返す', async () => {
    const running = await addRecording({ telop: 'queued' });
    await telopKey('enc', {
      blocked: 'transcribing',
      error: 'network',
      current: { recordingId: running.recordingId, doneMs: 30 * 60_000, totalMs: 60 * 60_000 },
    });
    await redis.set(redisKeys.telopsBacklog, JSON.stringify({ count: 14, at: NOW.getTime() }));
    const status = await loadTelopStatus(db, redis, NOW);
    expect(status.backlog).toBe(14);
    expect(status.workers).toHaveLength(1);
    expect(status.workers[0]).toMatchObject({
      state: 'ready',
      provider: 'cuda',
      blocked: 'transcribing',
      error: 'network',
      current: {
        recordingId: running.recordingId,
        playMediaId: running.mediaId,
        totalMs: 3_600_000,
      },
    });
  });

  it('Redisを読めなければreadable: false。設定とDBの数は返す', async () => {
    await addRecording({ telop: 'done', lineCount: 5 });
    const down = {
      scan: () => Promise.reject(new Error('down')),
      get: () => Promise.reject(new Error('down')),
    };
    const status = await loadTelopStatus(db, down, NOW);
    expect(status.readable).toBe(false);
    expect(status.workers).toEqual([]);
    expect(status.doneTotal).toBe(1);
  });

  it('読み取り済みの数（テロップなしも含む）と、今日（日本時間）済んだ数と長さ', async () => {
    const today = new Date('2026-12-01T00:30:00Z');
    const yesterday = new Date('2026-11-30T14:00:00Z');
    await addRecording({ telop: 'done', lineCount: 4, updatedAt: today, durationMs: HOUR });
    await addRecording({ telop: 'none', updatedAt: today, durationMs: HOUR / 2 });
    await addRecording({ telop: 'done', lineCount: 4, updatedAt: yesterday });
    await addRecording({ telop: 'queued' });
    const status = await loadTelopStatus(db, redis, NOW);
    expect(status.doneTotal).toBe(3);
    expect(status.today).toEqual({ count: 2, durationMs: HOUR * 1.5 });
  });

  it('失敗した番組：新しい順。数は全部', async () => {
    const a = await addRecording({ hoursAgo: 5, telop: 'failed', error: 'ファイルがない' });
    const b = await addRecording({ hoursAgo: 2, telop: 'failed' });
    const status = await loadTelopStatus(db, redis, NOW);
    expect(status.failedCount).toBe(2);
    expect(status.failures.map((f) => f.recordingId)).toEqual([b.recordingId, a.recordingId]);
    expect(status.failures[1]?.error).toBe('ファイルがない');
  });

  it('最近の一覧：新しく完了した順。場面の数、テロップなし、再生できる実体。件数で切り、続きがあればrecentMore', async () => {
    const old = await addRecording({
      telop: 'done',
      lineCount: 128,
      updatedAt: new Date('2026-12-01T01:00:00Z'),
    });
    const none = await addRecording({ telop: 'none', updatedAt: new Date('2026-12-01T02:00:00Z') });
    await addRecording({ telop: 'queued' });
    const all = await loadTelopStatus(db, redis, NOW);
    expect(all.recent.map((r) => [r.recordingId, r.lineCount, r.playMediaId])).toEqual([
      [none.recordingId, 0, none.mediaId],
      [old.recordingId, 128, old.mediaId],
    ]);
    expect(all.recentMore).toBe(false);
    const one = await loadTelopStatus(db, redis, NOW, 1);
    expect(one.recent).toHaveLength(1);
    expect(one.recentMore).toBe(true);
  });

  it('待ち：選んだジャンルのみ、放送が新しい順。3件と残りの数。いま読んでいる録画と、読み取り済みは入れない。オフなら空', async () => {
    const a = await addRecording({ hoursAgo: 1 });
    const b = await addRecording({ hoursAgo: 2 });
    const c = await addRecording({ hoursAgo: 3 });
    await addRecording({ hoursAgo: 4 });
    await addRecording({ hoursAgo: 5, genres: DRAMA });
    await addRecording({ hoursAgo: 6, telop: 'done', lineCount: 1 });
    const running = await addRecording({ hoursAgo: 0.5, telop: 'queued' });
    await telopKey('enc', {
      current: { recordingId: running.recordingId, doneMs: 1, totalMs: 2 },
    });
    const on = await loadTelopStatus(db, redis, NOW);
    expect(on.waiting.map((r) => r.recordingId)).toEqual([a, b, c].map((r) => r.recordingId));
    expect(on.waiting[0]?.playMediaId).toBe(a.mediaId);
    expect(on.waitingMore).toBe(1);
    await writeSetting(db, 'telops.enabled', false);
    const off = await loadTelopStatus(db, redis, NOW);
    expect(off.waiting).toEqual([]);
    expect(off.waitingMore).toBe(0);
  });

  it('「処理の状況」の1行：入れていなければ隠し、入れていれば待ちと実行中の数。読めなければreadable: false', async () => {
    expect(await loadTelopLine(redis)).toMatchObject({ visible: false, readable: true });
    await telopKey('a', { state: 'absent', provider: null });
    expect(await loadTelopLine(redis)).toMatchObject({ visible: false });
    await telopKey('b', { current: { recordingId: 1, doneMs: 1, totalMs: 2 } });
    await telopKey('c', {});
    await redis.set(redisKeys.telopsBacklog, JSON.stringify({ count: 14, at: NOW.getTime() }));
    expect(await loadTelopLine(redis)).toEqual({
      visible: true,
      readable: true,
      waiting: 14,
      running: 1,
      current: [{ recordingId: 1, percent: 50 }],
    });
    const down = {
      scan: () => Promise.reject(new Error('down')),
      get: () => Promise.reject(new Error('down')),
    };
    expect(await loadTelopLine(down as never)).toMatchObject({ visible: true, readable: false });
  });
});

describe('設定のAPI', () => {
  const get = (query = ''): Promise<Response> =>
    getSettings(new Request(`http://localhost/api/settings/telops${query}`));
  const put = (body: unknown): Promise<Response> =>
    putSettings(
      new Request('http://localhost/api/settings/telops', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );

  it('既定は、オンで[2, 5, 8]', async () => {
    expect(await (await get()).json()).toEqual({ enabled: true, genres: [2, 5, 8] });
  });

  it('オン・オフとジャンルを保存でき（ジャンルは整える）、合図が出る', async () => {
    expect(await (await put({ enabled: false })).json()).toMatchObject({
      saved: true,
      enabled: false,
      genres: [2, 5, 8],
    });
    expect(await (await put({ genres: [8, 2, 2, 10] })).json()).toMatchObject({
      enabled: false,
      genres: [2, 8, 10],
    });
    expect(holder.reconcile).toBe(2);
  });

  it('「ニュース・報道」と選べない番号と空の入力は400で、何も書かず、合図も出さない', async () => {
    for (const body of [{ genres: [0, 2] }, { genres: [99] }, { genres: ['x'] }, {}, null]) {
      expect((await put(body)).status).toBe(400);
    }
    expect(await (await get()).json()).toEqual({ enabled: true, genres: [2, 5, 8] });
    expect(holder.reconcile).toBe(0);
  });

  it('?genres=で、外すと結果が消える番組の数を返す（読み取り済み・テロップなしのみ数える）', async () => {
    await addRecording({ genres: DRAMA, telop: 'done', lineCount: 3 });
    await addRecording({ genres: DRAMA, telop: 'none' });
    await addRecording({ genres: VARIETY, telop: 'done', lineCount: 3 });
    await addRecording({ genres: DRAMA, telop: 'queued' });
    expect(await (await get('?genres=2,3,5')).json()).toMatchObject({ removeCount: 0 });
    expect(await (await get('?genres=2,5')).json()).toMatchObject({ removeCount: 2 });
    expect(await (await get('?genres=')).json()).toMatchObject({ removeCount: 3 });
    expect((await get('?genres=a')).status).toBe(400);
  });
});

describe('失敗した番組のやり直し', () => {
  const retry = (body: unknown): Promise<Response> =>
    postRetry(
      new Request('http://localhost/api/settings/telops/retry', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
  const methodVersion = async (recordingId: number) =>
    (await db.select().from(recordingTelops).where(eq(recordingTelops.recordingId, recordingId)))[0]
      ?.methodVersion;

  it('1本を指せばその1本のみ、指さなければ失敗したものすべて。待ち・済みは触らない', async () => {
    const a = (await addRecording({ telop: 'failed' })).recordingId;
    const b = (await addRecording({ telop: 'failed' })).recordingId;
    const queued = (await addRecording({ telop: 'queued' })).recordingId;
    const done = (await addRecording({ telop: 'done' })).recordingId;
    expect(await (await retry({ recordingId: a })).json()).toEqual({ requeued: 1 });
    expect([await methodVersion(a), await methodVersion(b)]).toEqual([0, 1]);
    expect(holder.reconcile).toBe(1);
    expect(await (await retry({})).json()).toEqual({ requeued: 2 });
    expect(await methodVersion(b)).toBe(0);
    expect([await methodVersion(queued), await methodVersion(done)]).toEqual([1, 1]);
  });

  it('やり直す番組がなければ0で、合図も出さない。不正な入力は400', async () => {
    const done = (await addRecording({ telop: 'done' })).recordingId;
    expect(await (await retry({ recordingId: done })).json()).toEqual({ requeued: 0 });
    expect(holder.reconcile).toBe(0);
    expect((await retry({ recordingId: -1 })).status).toBe(400);
  });
});
