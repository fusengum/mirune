import { fileURLToPath } from 'node:url';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  jobs,
  programMedia,
  programs,
  runMigrations,
  seed,
  storages,
} from '@mirune/shared/db';
import { cancelConvert, listCancelledConverts, restartConvert } from './convert-cancel';
import { listConvertFailures } from './convert-failures';
import { summarizeHomeStatus } from './home-messages';
import { loadRecordingStatus } from './status';
import { type TestService, startTestPostgres, withRecording } from '@mirune/shared/testing';

/* 変換の取り消し：状態の変わり方、数えない・一覧に出す条件、始め直し（本物のPostgres） */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let channelId: number;
let storageId: number;
const start = Date.parse('2026-11-02T12:00:00Z');
const RECORDER = 'ch_3273601072';

type ConvertedStatus =
  'queued' | 'extracting' | 'encoding' | 'verifying' | 'ready' | 'failed' | 'cancelled';
type BroadcastStatus = 'available' | 'overwritten' | 'copied';

/** 変換の行（status）と、同じ記録の放送画質の行（nullなら行なし）、変換の仕事（jobState）を作る */
async function add(
  id: number,
  status: ConvertedStatus,
  broadcast: BroadcastStatus | null,
  jobState: 'queued' | 'active' | null = null,
): Promise<number> {
  await db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id,
      mirakcProgramId: id,
      channelId,
      eventId: id % 65536,
      startAt: new Date(start + id * 1000),
      endAt: new Date(start + id * 1000 + 30 * 60_000),
      durationMs: 30 * 60_000,
      name: `取り消しの番組${id}`,
    });
  const record = { mirakcRecorder: RECORDER, mirakcRecordId: id, recordedFrom: new Date(start) };
  const [media] = await db
    .insert(programMedia)
    .values(
      await withRecording(db, {
        programId: id,
        kind: 'converted',
        status,
        quality: 'standard',
        storageId,
        ...record,
      }),
    )
    .returning({ id: programMedia.id });
  if (media === undefined) throw new Error('変換の行を作れなかった');
  if (broadcast !== null) {
    await db.insert(programMedia).values(
      await withRecording(db, {
        programId: id,
        kind: 'broadcast',
        status: broadcast,
        estimatedOverwriteAt: new Date(start + 86_400_000),
        ...record,
      }),
    );
  }
  if (jobState !== null) {
    await db.insert(jobs).values({
      kind: 'convert',
      programId: id,
      mediaId: media.id,
      queue: 'convert',
      bullmqJobId: `convert-${media.id}`,
      state: jobState,
      metrics: { progress: { percent: 10, etaSec: 100 } },
    });
  }
  // 同じ記録の行を同じ録画に結ぶ（録画の番号は、書く側が付ける）
  return media.id;
}

const statusOf = async (mediaId: number) =>
  (await db.select().from(programMedia).where(eq(programMedia.id, mediaId)))[0]?.status;
const jobStateOf = async (mediaId: number) =>
  (await db.select().from(jobs).where(eq(jobs.mediaId, mediaId)))[0]?.state;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  await seed(db);
  const [storage] = await db
    .insert(storages)
    .values({ name: 'cc', kind: 'archive', path: '/srv/mirune/archive/cc' })
    .returning({ id: storages.id });
  const [channel] = await db
    .insert(channels)
    .values({
      networkId: 32736,
      serviceId: 1072,
      mirakcServiceId: 3273601072,
      name: '取り消しの局',
      type: 'GR',
      channel: '27',
      transportGroup: 'GR27',
      timeshiftEnabled: true,
    })
    .returning({ id: channels.id });
  if (storage === undefined || channel === undefined) throw new Error('準備に失敗した');
  storageId = storage.id;
  channelId = channel.id;
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

describe('cancelConvert', () => {
  it('変換待ちを取り消す：行と仕事の履歴が取り消しになる', async () => {
    const mediaId = await add(100, 'queued', 'available', 'queued');
    const now = new Date('2026-11-08T03:00:00Z');
    expect(await cancelConvert(db, mediaId, now)).toEqual({
      status: 'cancelled',
      programId: 100,
      running: false,
    });
    expect(await statusOf(mediaId)).toBe('cancelled');
    const [job] = await db.select().from(jobs).where(eq(jobs.mediaId, mediaId));
    expect(job).toMatchObject({ state: 'cancelled', metrics: null });
    expect(job?.finishedAt).toEqual(now);
  });

  it('変換中（切り出し・変換・検証のどれでも）を取り消す：runningが真', async () => {
    for (const [id, status] of [
      [110, 'extracting'],
      [111, 'encoding'],
      [112, 'verifying'],
    ] as const) {
      const mediaId = await add(id, status, 'available', 'active');
      expect(await cancelConvert(db, mediaId)).toMatchObject({
        status: 'cancelled',
        running: true,
      });
      expect(await statusOf(mediaId)).toBe('cancelled');
      expect(await jobStateOf(mediaId)).toBe('cancelled');
    }
  });

  it('二度押しても同じ（already）。ない行はnot_found、完了・失敗はnot_cancellableで何も変えない', async () => {
    const mediaId = await add(120, 'queued', 'available', 'queued');
    await cancelConvert(db, mediaId);
    expect(await cancelConvert(db, mediaId)).toEqual({ status: 'already' });
    expect(await cancelConvert(db, 999_999_999)).toEqual({ status: 'not_found' });
    const ready = await add(121, 'ready', 'available');
    const failed = await add(122, 'failed', 'available');
    expect(await cancelConvert(db, ready)).toEqual({ status: 'not_cancellable' });
    expect(await cancelConvert(db, failed)).toEqual({ status: 'not_cancellable' });
    expect(await statusOf(ready)).toBe('ready');
    expect(await statusOf(failed)).toBe('failed');
  });

  it('放送画質の行は取り消しの対象にしない', async () => {
    await add(130, 'queued', 'available');
    const [broadcastRow] = await db
      .select({ id: programMedia.id })
      .from(programMedia)
      .where(and(eq(programMedia.programId, 130), eq(programMedia.kind, 'broadcast')));
    expect(await cancelConvert(db, broadcastRow?.id ?? 0)).toEqual({ status: 'not_found' });
    expect(
      (
        await db
          .select()
          .from(programMedia)
          .where(eq(programMedia.id, broadcastRow?.id ?? 0))
      )[0]?.status,
    ).toBe('available');
  });
});

describe('取り消した変換の数え方', () => {
  it('変換待ちにも失敗にも数えない。ホームのバナーにも出さない。DRが残っているものだけ一覧に出す', async () => {
    const before = await loadRecordingStatus(db);
    const base = before.channels.find((c) => c.id === channelId);
    const baseQueued = base?.convertQueued ?? 0;
    const baseFailed = base?.convertFailed ?? 0;
    const homeBefore = summarizeHomeStatus({ channels: before.channels, archive: [], hosts: [] });

    const withDr = await add(200, 'queued', 'available', 'queued');
    const overwritten = await add(201, 'queued', 'overwritten', 'queued');
    const copied = await add(202, 'encoding', 'copied', 'active');
    const waiting = await add(203, 'queued', 'available', 'queued');
    for (const id of [withDr, overwritten, copied]) await cancelConvert(db, id);

    const status = await loadRecordingStatus(db);
    const channel = status.channels.find((c) => c.id === channelId);
    // 待ちとして数えるのは、取り消していない1本のみ。変換中にも失敗にも数えない
    expect(channel?.convertQueued).toBe(baseQueued + 1);
    expect(channel?.convertFailed).toBe(baseFailed);
    const home = summarizeHomeStatus({ channels: status.channels, archive: [], hosts: [] });
    expect(home.alerts).toEqual(homeBefore.alerts);
    expect((await listConvertFailures(db)).some((f) => f.mediaId === withDr)).toBe(false);

    const listed = (await listCancelledConverts(db)).map((c) => c.mediaId);
    expect(listed).toContain(withDr);
    expect(listed).toContain(copied);
    // DRが上書きされた取り消しは出さない（行は残る）
    expect(listed).not.toContain(overwritten);
    expect(await statusOf(overwritten)).toBe('cancelled');
    expect(listed).not.toContain(waiting);
  });
});

describe('restartConvert', () => {
  it('DRが残っていれば変換待ちに戻す。二度押しても同じ（すでに待ち）。一覧から外れる', async () => {
    const mediaId = await add(300, 'queued', 'available', 'queued');
    await cancelConvert(db, mediaId);
    expect((await listCancelledConverts(db)).some((c) => c.mediaId === mediaId)).toBe(true);
    expect(await restartConvert(db, mediaId)).toEqual({ status: 'requeued', programId: 300 });
    expect(await statusOf(mediaId)).toBe('queued');
    expect(await restartConvert(db, mediaId)).toEqual({ status: 'already' });
    expect((await listCancelledConverts(db)).some((c) => c.mediaId === mediaId)).toBe(false);
  });

  it('DRが上書きされていればgone。行は取り消しのまま', async () => {
    const mediaId = await add(301, 'queued', 'overwritten', 'queued');
    await cancelConvert(db, mediaId);
    expect(await restartConvert(db, mediaId)).toEqual({ status: 'gone' });
    expect(await statusOf(mediaId)).toBe('cancelled');
  });

  it('取り消していない行はnot_cancelled（失敗は「変換をやり直す」の対象）、ない行はnot_found', async () => {
    const failed = await add(302, 'failed', 'available');
    const ready = await add(303, 'ready', 'available');
    expect(await restartConvert(db, failed)).toEqual({ status: 'not_cancelled' });
    expect(await restartConvert(db, ready)).toEqual({ status: 'not_cancelled' });
    expect(await restartConvert(db, 999_999_999)).toEqual({ status: 'not_found' });
    expect(await statusOf(failed)).toBe('failed');
  });
});
