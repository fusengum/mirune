import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  programMedia,
  programs,
  recordingCaptions,
  recordingTranscripts,
  runMigrations,
  seed,
  settings,
  storages,
  workers,
  writeSetting,
} from '@mirune/shared/db';
import { CAPTION_METHOD_VERSION, TRANSCRIPT_METHOD_VERSION } from '@mirune/shared/domain';
import { createRedisConnection, redisKeys } from '@mirune/shared/queue';
import {
  type TestService,
  createRecording,
  startTestPostgres,
  startTestRedis,
} from '@mirune/shared/testing';
import { GET as getSettings, PUT as putSettings } from '../app/api/settings/transcripts/route';
import { POST as postFetchRetry } from '../app/api/settings/transcripts/fetch-retry/route';
import { POST as postRetry } from '../app/api/settings/transcripts/retry/route';
import { jstDayStart, loadTranscriptLine, loadTranscriptStatus } from './transcript-status';

/*
 * 設定「音声の文字起こし」の状況と設定のAPI（docs/design/transcript-search.md §7.12）：本物のPostgresとRedis。
 * 状態の鍵と待ちの数はRedis、起こし済みの数と失敗した番組はDBから読む。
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
// 日本時間の2026-11-30 12:00
const NOW = new Date('2026-11-30T03:00:00Z');
const ALL = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 15];

let pg: TestService;
let redisService: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let redis: ReturnType<typeof createRedisConnection>;
let channelId = 0;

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
  await db.delete(recordingTranscripts);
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
  }
});

const asr = (name: string, value: object) =>
  redis.set(
    redisKeys.workerAsr(name),
    JSON.stringify({ configured: true, at: NOW.getTime(), ...value }),
    'EX',
    60,
  );

/** 録画と、その文字起こしの行を作る */
async function addTranscript(
  status: 'queued' | 'done' | 'none' | 'failed',
  over: {
    updatedAt?: Date;
    durationMs?: number;
    error?: string;
    genres?: { lv1: number; lv2: number }[];
    name?: string;
  } = {},
): Promise<number> {
  const { recordingId, programId } = await createRecording(db, { channelId });
  if (over.genres !== undefined || over.name !== undefined) {
    await db
      .update(programs)
      .set({
        ...(over.genres === undefined ? {} : { genres: over.genres }),
        ...(over.name === undefined ? {} : { name: over.name }),
      })
      .where(eq(programs.id, programId));
  }
  await db.insert(recordingTranscripts).values({
    recordingId,
    status,
    methodVersion: TRANSCRIPT_METHOD_VERSION,
    durationMs: over.durationMs ?? 1_800_000,
    error: over.error ?? null,
    ...(over.updatedAt === undefined ? {} : { updatedAt: over.updatedAt }),
  });
  return recordingId;
}

describe('日本時間の今日の始まり', () => {
  it('日本時間の0時（UTCでは前の日の15時）', () => {
    expect(jstDayStart(NOW).toISOString()).toBe('2026-11-29T15:00:00.000Z');
    expect(jstDayStart(new Date('2026-11-29T14:59:59Z')).toISOString()).toBe(
      '2026-11-28T15:00:00.000Z',
    );
  });
});

describe('状況の読み出し', () => {
  it('鍵がなければworkersは空、設定は既定（オン、すべてのジャンル）', async () => {
    const status = await loadTranscriptStatus(db, redis, NOW);
    expect(status).toMatchObject({
      readable: true,
      settings: { enabled: true, genres: ALL },
      workers: [],
      backlog: null,
      doneTotal: 0,
      today: { count: 0, durationMs: 0 },
      failedCount: 0,
      failures: [],
    });
  });

  it('動作中：鍵の中身、今の番組（DBから）、待ちの数を返す。マシンの時間帯と呼び名もDBから', async () => {
    await db.insert(workers).values({
      name: 'enc',
      displayName: '変換PC',
      roles: ['encoder'],
      flavor: 'nvidia',
      encodeWindowStart: 1,
      encodeWindowEnd: 7,
    });
    const recordingId = await addTranscript('queued', { name: '町中華めぐり' });
    await asr('enc', {
      state: 'ready',
      device: 'cuda',
      blocked: 'window',
      current: { recordingId, doneMs: 600_000, totalMs: 1_800_000 },
    });
    await redis.set(
      redisKeys.transcriptsBacklog,
      JSON.stringify({ count: 132, at: NOW.getTime() }),
    );

    const status = await loadTranscriptStatus(db, redis, NOW);
    expect(status.backlog).toBe(132);
    expect(status.workers).toHaveLength(1);
    expect(status.workers[0]).toMatchObject({
      label: '変換PC',
      configured: true,
      state: 'ready',
      device: 'cuda',
      blocked: 'window',
      window: { start: 1, end: 7 },
      nvidia: true,
      current: {
        recordingId,
        programName: '町中華めぐり',
        channelName: 'こだまテレビ',
        doneMs: 600_000,
        totalMs: 1_800_000,
        programDurationMs: 1_800_000,
      },
    });
  });

  it('マシンが複数なら、鍵ごとに1台ぶん。DBにないマシンは鍵の名前で呼ぶ', async () => {
    await asr('b-machine', {
      state: 'downloading',
      download: { doneBytes: 1, totalBytes: 4, bytesPerSec: 2 },
    });
    await asr('a-machine', { state: 'absent', configured: false });
    const status = await loadTranscriptStatus(db, redis, NOW);
    expect(status.workers.map((w) => [w.label, w.state])).toEqual([
      ['a-machine', 'absent'],
      ['b-machine', 'downloading'],
    ]);
    expect(status.workers[1]?.download).toEqual({ doneBytes: 1, totalBytes: 4, bytesPerSec: 2 });
  });

  it('壊れた待ちの数は、数えていないものとして扱う', async () => {
    await redis.set(redisKeys.transcriptsBacklog, 'broken');
    expect((await loadTranscriptStatus(db, redis, NOW)).backlog).toBeNull();
  });

  it('Redisを読めなければreadable: false。設定とDBの数は返す', async () => {
    await addTranscript('done');
    const broken = {
      scan: () => Promise.reject(new Error('down')),
      get: () => Promise.reject(new Error('down')),
    };
    const status = await loadTranscriptStatus(db, broken, NOW);
    expect(status).toMatchObject({ readable: false, workers: [], backlog: null, doneTotal: 1 });
    expect(await loadTranscriptLine(broken)).toMatchObject({ visible: true, readable: false });
  });

  it('起こし済みの数と、今日（日本時間）済んだ数と長さ', async () => {
    await addTranscript('done', {
      updatedAt: new Date('2026-11-29T15:00:00Z'),
      durationMs: 3_600_000,
    });
    await addTranscript('done', {
      updatedAt: new Date('2026-11-30T02:00:00Z'),
      durationMs: 1_800_000,
    });
    // 昨日（日本時間）、音声なし、待ちは今日に数えない
    await addTranscript('done', {
      updatedAt: new Date('2026-11-29T14:59:00Z'),
      durationMs: 600_000,
    });
    await addTranscript('none', { updatedAt: new Date('2026-11-30T02:00:00Z') });
    await addTranscript('queued', { updatedAt: new Date('2026-11-30T02:00:00Z') });
    const status = await loadTranscriptStatus(db, redis, NOW);
    expect(status.doneTotal).toBe(3);
    expect(status.today).toEqual({ count: 2, durationMs: 5_400_000 });
  });

  it('失敗した番組：新しい順、20件まで。数は全部', async () => {
    for (let i = 0; i < 22; i += 1) await addTranscript('failed', { error: `e${i}` });
    const status = await loadTranscriptStatus(db, redis, NOW);
    expect(status.failedCount).toBe(22);
    expect(status.failures).toHaveLength(20);
    const times = status.failures.map((f) => Date.parse(f.startAt));
    expect([...times].sort((a, b) => b - a)).toEqual(times);
    expect(status.failures[0]).toMatchObject({
      channelName: 'こだまテレビ',
      programDurationMs: 1_800_000,
    });
  });

  it('「処理の状況」の1行：入れていなければ隠し、入れていれば待ちと実行中の数', async () => {
    expect(await loadTranscriptLine(redis)).toEqual({
      visible: false,
      readable: true,
      waiting: 0,
      running: 0,
      current: [],
    });
    await asr('a', { configured: false, state: 'absent' });
    expect((await loadTranscriptLine(redis)).visible).toBe(false);
    const recordingId = await addTranscript('queued');
    await asr('b', { state: 'ready', current: { recordingId, doneMs: 1, totalMs: 2 } });
    await redis.set(redisKeys.transcriptsBacklog, JSON.stringify({ count: 7, at: NOW.getTime() }));
    expect(await loadTranscriptLine(redis)).toEqual({
      visible: true,
      readable: true,
      waiting: 7,
      running: 1,
      current: [{ recordingId, percent: 50 }],
    });
  });
});

const put = (body: unknown): Promise<Response> =>
  putSettings(
    new Request('http://localhost/api/settings/transcripts', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
const get = (query = ''): Promise<Response> =>
  getSettings(new Request(`http://localhost/api/settings/transcripts${query}`));
const stored = async (key: string): Promise<unknown> =>
  (await db.select().from(settings).where(eq(settings.key, key)))[0]?.value;

describe('最近の文字起こしの一覧', () => {
  let storageId = 0;
  const HOUR = 3_600_000;
  beforeEach(async () => {
    await db.delete(programMedia);
    storageId =
      (await db.select().from(storages))[0]?.id ??
      (
        await db
          .insert(storages)
          .values({ name: 'archive', kind: 'archive', path: '/srv/mirune/archive/main' })
          .returning({ id: storages.id })
      )[0]?.id ??
      0;
  });

  /** 録画を作り、読める実体（変換済み、または放送画質）と、文字起こしの行（なければ待ちの候補）を付ける */
  async function addRecording(
    over: {
      hoursAgo: number;
      media?: 'converted' | 'broadcast' | 'none';
      transcript?: 'queued' | 'done' | 'none' | 'failed';
      lineCount?: number;
      updatedAt?: Date;
      genres?: { lv1: number; lv2: number }[];
      captionLines?: number;
    } = { hoursAgo: 1 },
  ) {
    const { recordingId, programId } = await createRecording(db, {
      channelId,
      startAt: new Date(NOW.getTime() - over.hoursAgo * HOUR),
    });
    if (over.genres !== undefined) {
      await db.update(programs).set({ genres: over.genres }).where(eq(programs.id, programId));
    }
    let mediaId: number | null = null;
    if (over.media !== 'none') {
      const converted = (over.media ?? 'converted') === 'converted';
      const [row] = await db
        .insert(programMedia)
        .values({
          programId,
          recordingId,
          kind: converted ? 'converted' : 'broadcast',
          status: converted ? 'ready' : 'recorded',
          quality: converted ? 'standard' : null,
          storageId,
          path: `/srv/mirune/archive/main/${recordingId}.ts`,
          sizeBytes: 1_000,
          durationMs: 1_800_000,
        })
        .returning({ id: programMedia.id });
      mediaId = row?.id ?? null;
    }
    if (over.transcript !== undefined) {
      await db.insert(recordingTranscripts).values({
        recordingId,
        status: over.transcript,
        methodVersion: TRANSCRIPT_METHOD_VERSION,
        // 同じ実体で失敗した録画は、自動では積み直さない
        sourceMediaId: mediaId,
        lineCount: over.lineCount ?? 0,
        ...(over.updatedAt === undefined ? {} : { updatedAt: over.updatedAt }),
      });
    }
    if (over.captionLines !== undefined) {
      await db.insert(recordingCaptions).values({
        recordingId,
        status: 'done',
        attempt: 0,
        methodVersion: CAPTION_METHOD_VERSION,
        originPts: 900_000,
        lineCount: over.captionLines,
      });
    }
    return { recordingId, mediaId };
  }

  it('完了した番組：新しく完了した順。文の数、言葉なし、再生できる実体（変換済みが先）', async () => {
    const old = await addRecording({
      hoursAgo: 9,
      transcript: 'done',
      lineCount: 475,
      updatedAt: new Date('2026-11-30T01:00:00Z'),
    });
    const silent = await addRecording({
      hoursAgo: 8,
      media: 'broadcast',
      transcript: 'none',
      updatedAt: new Date('2026-11-30T02:00:00Z'),
    });
    const lost = await addRecording({
      hoursAgo: 7,
      media: 'none',
      transcript: 'done',
      lineCount: 10,
      updatedAt: new Date('2026-11-30T02:30:00Z'),
    });
    // 失敗と待ちは完了に出さない
    await addRecording({ hoursAgo: 6, transcript: 'failed', updatedAt: NOW });
    await addRecording({ hoursAgo: 5, transcript: 'queued', updatedAt: NOW });

    const status = await loadTranscriptStatus(db, redis, NOW);
    expect(status.recent.map((r) => r.recordingId)).toEqual([
      lost.recordingId,
      silent.recordingId,
      old.recordingId,
    ]);
    expect(status.recent.map((r) => [r.lineCount, r.playMediaId])).toEqual([
      [10, null],
      [0, silent.mediaId],
      [475, old.mediaId],
    ]);
    expect(status.recent[2]).toMatchObject({
      channelName: 'こだまテレビ',
      programDurationMs: 1_800_000,
    });
    expect(status.recentMore).toBe(false);
  });

  it('完了した番組：件数の指定で切り、続きがあればrecentMore', async () => {
    for (let i = 0; i < 3; i += 1) {
      await addRecording({
        hoursAgo: 10 - i,
        transcript: 'done',
        lineCount: 1,
        updatedAt: new Date(NOW.getTime() - (3 - i) * 60_000),
      });
    }
    const first = await loadTranscriptStatus(db, redis, NOW, 2);
    expect(first.recent).toHaveLength(2);
    expect(first.recentMore).toBe(true);
    const all = await loadTranscriptStatus(db, redis, NOW, 3);
    expect(all.recent).toHaveLength(3);
    expect(all.recentMore).toBe(false);
  });

  it('待ち：字幕のない録画が先、放送が新しい順。3件と残りの数。いま起こしている録画と通販は入れない', async () => {
    await addRecording({ hoursAgo: 1, captionLines: 20 });
    const a = await addRecording({ hoursAgo: 2 });
    const b = await addRecording({ hoursAgo: 3 });
    const c = await addRecording({ hoursAgo: 4 });
    await addRecording({ hoursAgo: 5 });
    const running = await addRecording({ hoursAgo: 0.5, transcript: 'queued' });
    await addRecording({ hoursAgo: 0.2, genres: [{ lv1: 0x2, lv2: 0x4 }] });
    await addRecording({ hoursAgo: 6, media: 'none' });
    await asr('enc', {
      state: 'ready',
      device: 'cuda',
      current: { recordingId: running.recordingId, doneMs: 1, totalMs: 2 },
    });

    const status = await loadTranscriptStatus(db, redis, NOW);
    expect(status.waiting.map((r) => r.recordingId)).toEqual([
      a.recordingId,
      b.recordingId,
      c.recordingId,
    ]);
    expect(status.waiting[0]?.playMediaId).toBe(a.mediaId);
    // 残りは、字幕のある録画と、4番目の録画
    expect(status.waitingMore).toBe(2);
  });

  it('待ち：オフなら空。起こし済み・同じ実体で失敗した録画は待ちに入れない', async () => {
    await addRecording({ hoursAgo: 1, transcript: 'failed' });
    await addRecording({ hoursAgo: 2, transcript: 'none' });
    await addRecording({ hoursAgo: 3 });
    const on = await loadTranscriptStatus(db, redis, NOW);
    expect(on.waiting).toHaveLength(1);
    expect(on.waitingMore).toBe(0);
    await writeSetting(db, 'transcripts.enabled', false);
    const off = await loadTranscriptStatus(db, redis, NOW);
    expect(off.waiting).toEqual([]);
    expect(off.waitingMore).toBe(0);
  });

  it('今の番組にも、再生できる実体の番号を付ける', async () => {
    const running = await addRecording({ hoursAgo: 1, transcript: 'queued' });
    await asr('enc', {
      state: 'ready',
      device: 'cuda',
      current: { recordingId: running.recordingId, doneMs: 1, totalMs: 2 },
    });
    const status = await loadTranscriptStatus(db, redis, NOW);
    expect(status.workers[0]?.current?.playMediaId).toBe(running.mediaId);
  });
});

describe('設定のAPI', () => {
  it('既定は、オンですべてのジャンル', async () => {
    const response = await get();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ enabled: true, genres: ALL });
  });

  it('オン・オフだけを保存でき、ジャンルは変えない。合図が出る', async () => {
    const response = await put({ enabled: false });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ saved: true, enabled: false, genres: ALL });
    expect(await stored('transcripts.enabled')).toBe(false);
    expect(holder.reconcile).toBe(1);
  });

  it('ジャンルは整えて保存する（重なりを除き、小さい順）', async () => {
    const response = await put({ genres: [3, 1, 3] });
    expect(await response.json()).toEqual({ saved: true, enabled: true, genres: [1, 3] });
    expect(await stored('transcripts.genres')).toEqual([1, 3]);
    expect(await (await get()).json()).toEqual({ enabled: true, genres: [1, 3] });
  });

  it('すべて外した（空）も保存できる', async () => {
    expect((await put({ genres: [] })).status).toBe(200);
    expect(await stored('transcripts.genres')).toEqual([]);
  });

  it('不正な入力は400で、何も書かず、合図も出さない', async () => {
    for (const body of [{ genres: [99] }, { genres: ['a'] }, { enabled: 'yes' }, {}, 'not json']) {
      expect((await put(body)).status).toBe(400);
    }
    expect(await stored('transcripts.genres')).toEqual(ALL);
    expect(await stored('transcripts.enabled')).toBe(true);
    expect(holder.reconcile).toBe(0);
  });

  it('値の形が違えば（手で書き換えられたとき）その設定のみ既定を返す', async () => {
    await writeSetting(db, 'transcripts.enabled', false);
    await db.update(settings).set({ value: 'bad' }).where(eq(settings.key, 'transcripts.genres'));
    expect(await (await get()).json()).toEqual({ enabled: false, genres: ALL });
  });

  it('?genres=で、外すと文字起こしの結果が消える番組の数を返す（起こし済みのみ数える）', async () => {
    const DRAMA = { lv1: 3, lv2: 0 };
    const NEWS = { lv1: 0, lv2: 0 };
    await addTranscript('done', { genres: [DRAMA] });
    await addTranscript('done', { genres: [DRAMA] });
    await addTranscript('done', { genres: [NEWS] });
    await addTranscript('queued', { genres: [DRAMA] });
    expect(await (await get(`?genres=${ALL.join(',')}`)).json()).toMatchObject({ removeCount: 0 });
    expect(await (await get('?genres=0,1,2')).json()).toMatchObject({ removeCount: 2 });
    expect(await (await get('?genres=')).json()).toMatchObject({ removeCount: 3 });
    expect((await get('?genres=a')).status).toBe(400);
  });
});

describe('失敗した番組のやり直し', () => {
  const retry = (body: unknown): Promise<Response> =>
    postRetry(
      new Request('http://localhost/api/settings/transcripts/retry', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
  const methodVersion = async (recordingId: number) =>
    (
      await db
        .select()
        .from(recordingTranscripts)
        .where(eq(recordingTranscripts.recordingId, recordingId))
    )[0]?.methodVersion;

  it('1本を指せばその1本のみ、指さなければ失敗したものすべて。待ち・済みは触らない', async () => {
    const a = await addTranscript('failed');
    const b = await addTranscript('failed');
    const queued = await addTranscript('queued');
    const done = await addTranscript('done');

    expect(await (await retry({ recordingId: a })).json()).toEqual({ requeued: 1 });
    expect([await methodVersion(a), await methodVersion(b)]).toEqual([
      0,
      TRANSCRIPT_METHOD_VERSION,
    ]);
    expect(holder.reconcile).toBe(1);

    expect(await (await retry({})).json()).toEqual({ requeued: 2 });
    expect(await methodVersion(b)).toBe(0);
    expect([await methodVersion(queued), await methodVersion(done)]).toEqual([
      TRANSCRIPT_METHOD_VERSION,
      TRANSCRIPT_METHOD_VERSION,
    ]);
  });

  it('やり直す番組がなければ0で、合図も出さない。不正な入力は400', async () => {
    const done = await addTranscript('done');
    expect(await (await retry({ recordingId: done })).json()).toEqual({ requeued: 0 });
    expect(holder.reconcile).toBe(0);
    expect((await retry({ recordingId: -1 })).status).toBe(400);
  });
});

describe('もう一度取得する', () => {
  it('encoderへの合図をRedisに置く（期限つき）。置けなければ503', async () => {
    const response = await postFetchRetry();
    expect(response.status).toBe(202);
    expect(await redis.exists(redisKeys.asrFetchRetry)).toBe(1);
    const ttl = await redis.ttl(redisKeys.asrFetchRetry);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(600);

    holder.redis = { set: () => Promise.reject(new Error('down')) };
    try {
      expect((await postFetchRetry()).status).toBe(503);
    } finally {
      holder.redis = redis;
    }
  });
});
