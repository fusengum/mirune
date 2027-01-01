import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { and, eq, getTableColumns } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  channels,
  encodeProfiles,
  jobs,
  keeps,
  programMedia,
  programs,
  recordings,
  users,
} from '@mirune/shared/db';
import { CONVERT_RECORD_GONE } from '@mirune/shared/domain';
import { convertPayloadSchema } from '@mirune/shared/queue';
import { createMirakcClient } from '@mirune/shared/mirakc';
import { MockMirakc } from '../../testing/mock-mirakc';
import { writeOrphanRing } from '../../testing/orphan-fixture';
import { type World, startWorld } from '../../testing/world';
import { enqueueConvert, loadConvertContext } from './convert-jobs';
import { reconcileAll } from './reconcile';
import { withRecording } from '@mirune/shared/testing';

/*
 * 全録から外した局の録画（放送画質がdetached）でも、変換が最後まで済む（docs/design/retention.md §7.6）：
 *  - 外した局の録画で変換の行がないものを、リングを元にconvert-ringに積む（期限が近いものが先）
 *  - 外す前に積まれていた待ちの変換は、リングを元に積み直す
 *  - 外した時点で動いていて、records APIの404で失敗した変換は、1回だけ積み直す
 */

let world: World;
const mock = new MockMirakc();
let url: string;
let nhkChannelId: number;
let storagePath: string;
let programSeq = 0;

const NHK = 3273601024;
const nowSec = () => Math.floor(Date.now() / 1000);

beforeAll(async () => {
  world = await startWorld();
  url = await mock.start();
  storagePath = join(world.ringRoot, 'server1');
  const [nhk] = await world.db
    .insert(channels)
    .values({
      networkId: 32736,
      serviceId: 1024,
      mirakcServiceId: NHK,
      name: 'NHK総合１',
      type: 'GR',
      channel: '27',
      transportGroup: 'GR27',
      timeshiftEnabled: false,
      ringDays: '2',
    })
    .returning({ id: channels.id });
  if (nhk === undefined) throw new Error('準備に失敗した');
  nhkChannelId = nhk.id;
}, 240_000);

afterAll(async () => {
  await mock.stop();
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  await rm(storagePath, { recursive: true, force: true });
  await mkdir(storagePath, { recursive: true });
  mock.reset();
  // 全録しているのは日テレのみ（NHKは外した局）
  mock.addRecorder({
    name: 'ch_3273801040',
    serviceId: 1040,
    networkId: 32738,
    mirakcServiceId: 3273801040,
    recording: true,
  });
});

const reconcile = () =>
  reconcileAll(world.deps({ client: createMirakcClient({ baseUrl: url }), mirakcABaseUrl: url }));

async function addBroadcast(
  recordId: number,
  options: {
    status?: 'recording' | 'available' | 'detached';
    durationMs?: number;
    sizeBytes?: number;
  } = {},
) {
  const n = ++programSeq;
  const id = 900_000_000_000 + n;
  const durationMs = options.durationMs ?? 3_600_000;
  await world.db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id,
      mirakcProgramId: id,
      channelId: nhkChannelId,
      eventId: n,
      startAt: new Date(Date.UTC(2026, 10, 6, 10, 0)),
      endAt: new Date(Date.UTC(2026, 10, 6, 11, 0)),
      durationMs: 3_600_000,
      name: `番組${n}`,
    });
  const [row] = await world.db
    .insert(programMedia)
    .values(
      await withRecording(world.db, {
        programId: id,
        kind: 'broadcast',
        status: options.status ?? 'available',
        mirakcRecorder: `ch_${NHK}`,
        mirakcRecordId: recordId,
        recordedFrom: new Date(Date.UTC(2026, 10, 6, 10, 0)),
        recordedTo: new Date(Date.UTC(2026, 10, 6, 10, 0) + durationMs),
        durationMs,
        sizeBytes: options.sizeBytes ?? 188 * 1000,
      }),
    )
    .returning({ id: programMedia.id });
  if (row === undefined) throw new Error('実体を作れなかった');
  return { mediaId: row.id, programId: id, recordId };
}

async function profileSnapshot() {
  const [profile] = await world.db.select().from(encodeProfiles).limit(1);
  if (profile === undefined) throw new Error('変換の設定がない');
  return {
    profileId: profile.id,
    snapshot: {
      id: profile.id,
      name: profile.name,
      fpsMode: profile.fpsMode,
      deinterlace: profile.deinterlace,
      qualityParams: profile.qualityParams,
      extraArgs: profile.extraArgs,
    },
  };
}

/** 変換の行（status）を作る。外す前の状態（放送画質はavailable）で作り、あとで外す */
async function addConverted(
  b: { programId: number; recordId: number },
  status: 'queued' | 'failed',
) {
  const { profileId, snapshot } = await profileSnapshot();
  const [row] = await world.db
    .insert(programMedia)
    .values(
      await withRecording(world.db, {
        programId: b.programId,
        kind: 'converted',
        status,
        quality: 'standard',
        profileId,
        profileSnapshot: snapshot,
        storageId: world.archiveId,
        durationMs: 3_600_000,
        mirakcRecorder: `ch_${NHK}`,
        mirakcRecordId: b.recordId,
        recordedFrom: new Date(Date.UTC(2026, 10, 6, 10, 0)),
        recordedTo: new Date(Date.UTC(2026, 10, 6, 11, 0)),
      }),
    )
    .returning({ id: programMedia.id });
  if (row === undefined) throw new Error('変換の行を作れなかった');
  return row.id;
}

const convertedOf = async (recordId: number) => {
  const [row] = await world.db
    .select({ ...getTableColumns(programMedia), mirakcRecorder: recordings.mirakcRecorder })
    .from(programMedia)
    .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
    .where(and(eq(programMedia.kind, 'converted'), eq(recordings.mirakcRecordId, recordId)));
  return row;
};
const ringJob = (mediaId: number) => world.queues.convertRing.getJob(`convert-${mediaId}`);

describe('外した局の録画の変換を積む', () => {
  it('外した局の「残っている」録画の変換を、リングを元にconvert-ringに積む（通常のキューには積まない）', async () => {
    const ring = await writeOrphanRing(storagePath, NHK, nowSec() - 3600, [1_790_100_001]);
    const b = await addBroadcast(1_790_100_001);

    await reconcile();

    const converted = await convertedOf(1_790_100_001);
    expect(converted).toMatchObject({ status: 'queued', mirakcRecorder: `ch_${NHK}` });
    const job = await ringJob(converted?.id ?? 0);
    expect(job).toBeDefined();
    const payload = convertPayloadSchema.parse(job?.data);
    expect(payload.source).toEqual({
      kind: 'ring',
      tsFile: ring.tsFile,
      dataFile: ring.dataFile,
      recordId: 1_790_100_001,
      expectedSizeBytes: 188 * 1000,
    });
    expect(payload.programId).toBe(b.programId);
    expect(await world.queues.convert.getJob(`convert-${converted?.id}`)).toBeUndefined();
    expect(await world.queues.convertUrgent.getJob(`convert-${converted?.id}`)).toBeUndefined();
    const [history] = await world.db
      .select()
      .from(jobs)
      .where(eq(jobs.mediaId, converted?.id ?? 0));
    expect(history).toMatchObject({ kind: 'convert', state: 'queued', queue: 'convert-ring' });
  });

  it('録画中に外して途中までになった番組（is_partial）も変換する。短すぎる記録は変換しない', async () => {
    await writeOrphanRing(storagePath, NHK, nowSec() - 3600, [1_790_100_011, 1_790_100_012]);
    await addBroadcast(1_790_100_011, { status: 'recording', durationMs: 20 * 60_000 });
    const tiny = await addBroadcast(1_790_100_012, { durationMs: 3_000 });

    await reconcile();

    const partial = await convertedOf(1_790_100_011);
    expect(partial?.isPartial).toBe(true);
    expect(await ringJob(partial?.id ?? 0)).toBeDefined();
    expect(await convertedOf(1_790_100_012)).toBeUndefined();
    const [skipped] = await world.db
      .select({ reason: programMedia.convertSkipReason })
      .from(programMedia)
      .where(eq(programMedia.id, tiny.mediaId));
    expect(skipped?.reason).toBe('too_short');
  });

  it('リングを削除する時期が近い順に優先度を付ける。残した番組は最優先', async () => {
    // 外した時刻が古いほど、削除する時期が近い
    await writeOrphanRing(storagePath, NHK, nowSec() - 36 * 3600, [1_790_100_021]);
    await writeOrphanRing(storagePath, NHK, nowSec() - 2 * 3600, [1_790_100_022]);
    await writeOrphanRing(storagePath, NHK, nowSec() - 1800, [1_790_100_023]);
    await addBroadcast(1_790_100_021);
    await addBroadcast(1_790_100_022);
    const keptBroadcast = await addBroadcast(1_790_100_023);
    await world.db.insert(users).values({ login: 'a@example.com', displayName: 'A' });
    await world.db.insert(keeps).values({ programId: keptBroadcast.programId });

    await reconcile();

    const priorities = new Map<number, number>();
    for (const recordId of [1_790_100_021, 1_790_100_022, 1_790_100_023]) {
      const row = await convertedOf(recordId);
      const job = await ringJob(row?.id ?? 0);
      expect(job).toBeDefined();
      priorities.set(recordId, job?.opts.priority ?? 0);
    }
    const nearPriority = priorities.get(1_790_100_021) ?? 0;
    const farPriority = priorities.get(1_790_100_022) ?? 0;
    expect(nearPriority).toBeGreaterThan(0);
    expect(nearPriority).toBeLessThan(farPriority);
    // 残した番組は優先度なし（0）で、どれよりも先に取られる
    expect(priorities.get(1_790_100_023)).toBe(0);
  });
});

describe('外す前に積まれていた変換', () => {
  it('待っていたジョブは取り除き、リングを元にconvert-ringへ積み直す（二重に積まない）', async () => {
    // 外す前の状態：全録中の記録（available）の変換を、通常のキューに積む
    const b = await addBroadcast(1_790_100_031);
    const convertedId = await addConverted(b, 'queued');
    const deps = world.deps({ mirakcABaseUrl: url });
    const ctx = await loadConvertContext(deps, convertedId);
    if (ctx === null) throw new Error('文脈がない');
    await enqueueConvert(deps, ctx);
    const oldJob =
      (await world.queues.convert.getJob(`convert-${convertedId}`)) ??
      (await world.queues.convertUrgent.getJob(`convert-${convertedId}`));
    expect(convertPayloadSchema.parse(oldJob?.data).source).toBeUndefined();

    const ring = await writeOrphanRing(storagePath, NHK, nowSec() - 3600, [1_790_100_031]);
    await reconcile();

    expect(await world.queues.convert.getJob(`convert-${convertedId}`)).toBeUndefined();
    expect(await world.queues.convertUrgent.getJob(`convert-${convertedId}`)).toBeUndefined();
    const job = await ringJob(convertedId);
    expect(convertPayloadSchema.parse(job?.data).source).toMatchObject({
      kind: 'ring',
      tsFile: ring.tsFile,
    });
    // 変換の行は増えない
    const rows = await world.db
      .select()
      .from(programMedia)
      .where(and(eq(programMedia.kind, 'converted'), eq(programMedia.programId, b.programId)));
    expect(rows).toHaveLength(1);
    await reconcile();
    expect(await world.queues.convertRing.count()).toBe(1);
  });
});

describe('記録を取れずに失敗した変換の積み直し（1回だけ）', () => {
  async function failedWithGone(recordId: number, queue: string) {
    await writeOrphanRing(storagePath, NHK, nowSec() - 3600, [recordId]);
    const b = await addBroadcast(recordId);
    const mediaId = await addConverted(b, 'failed');
    await world.db.insert(jobs).values({
      kind: 'convert',
      programId: b.programId,
      mediaId,
      queue,
      bullmqJobId: `convert-${mediaId}`,
      state: 'failed',
      attempt: 1,
      error: CONVERT_RECORD_GONE,
    });
    return mediaId;
  }
  const statusOf = async (mediaId: number) =>
    (await world.db.select().from(programMedia).where(eq(programMedia.id, mediaId)))[0]?.status;

  it('records APIの404で失敗したものは、待ちに戻してリングを元に積み直す', async () => {
    const mediaId = await failedWithGone(1_790_100_041, 'convert-urgent');
    await reconcile();
    expect(await statusOf(mediaId)).toBe('queued');
    expect(await ringJob(mediaId)).toBeDefined();
  });

  it('リングを読んでも失敗した（最後のジョブがconvert-ring）ものは、もう戻さない', async () => {
    const mediaId = await failedWithGone(1_790_100_042, 'convert-ring');
    await reconcile();
    expect(await statusOf(mediaId)).toBe('failed');
    expect(await ringJob(mediaId)).toBeUndefined();
  });

  it('1回戻したあと、リングを元にした変換が失敗したら、もう戻さない', async () => {
    const mediaId = await failedWithGone(1_790_100_043, 'convert-urgent');
    await reconcile();
    expect(await ringJob(mediaId)).toBeDefined();
    // リングを元にした変換の失敗（jobsの行はconvert-ring、変換の行は失敗）
    await world.db
      .update(jobs)
      .set({ state: 'failed', error: CONVERT_RECORD_GONE })
      .where(and(eq(jobs.mediaId, mediaId), eq(jobs.queue, 'convert-ring')));
    await world.db
      .update(programMedia)
      .set({ status: 'failed' })
      .where(eq(programMedia.id, mediaId));
    await (await ringJob(mediaId))?.remove();
    await reconcile();
    expect(await statusOf(mediaId)).toBe('failed');
    expect(await ringJob(mediaId)).toBeUndefined();
  });
});
