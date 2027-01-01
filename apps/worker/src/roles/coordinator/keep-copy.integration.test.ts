import { access, mkdir, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { UnrecoverableError, Worker } from 'bullmq';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  channels,
  insertKeep,
  jobs,
  keepOwners,
  keeps,
  notifications,
  programMedia,
  programs,
  qualityRules,
  recordings,
  series,
  seriesRules,
  storages,
  users,
  writeSetting,
} from '@mirune/shared/db';
import { ringFilesOf } from '@mirune/shared/domain';
import { MirakcApiError, type MirakcClient, createMirakcClient } from '@mirune/shared/mirakc';
import {
  BULL_PREFIX,
  KEEP_COPY_GONE,
  type KeepCopyPayload,
  jobIds,
  keepCopyPayloadSchema,
  redisKeys,
  queueNames,
  registryPayloadSchema,
} from '@mirune/shared/queue';
import { pino } from 'pino';
import { createStorageMarkerGuard, type StorageMarkerGuard } from '../../adapters/storage-marker';
import { RetryLater } from '../../jobs/convert';
import { KeepCopyCancelled, runKeepCopy } from '../../jobs/keep-copy';
import { MockMirakc } from '../../testing/mock-mirakc';
import { writeOrphanRing } from '../../testing/orphan-fixture';
import { syntheticTs } from '../../testing/ts-time-fixture';
import { DAY, GB, type World, startWorld } from '../../testing/world';
import { EMPTY_RING_CONFIRM_MS, reconcileAll, reconcileRecorder } from './reconcile';
import {
  mirrorKeepCopyFailure,
  registerKeepCopy,
  repairCopiedMedia,
  startKeepCopyMirror,
  sweepStalePartialCopies,
  syncKeepCopies,
} from './keep-copy';
import { runRetention } from './retention';
import { withRecording } from '@mirune/shared/testing';

/*
 * 残した番組の放送画質のコピー：
 *  coordinatorが、録画が終わった残した番組の放送画質をコピーに積み（上書きまでの残り時間で優先度）、
 *  encoderのジョブがリングまたはAPIからarchiveへコピーして、coordinatorが登録する。
 */

let world: World;
const mock = new MockMirakc();
let url: string;
let storagePath: string;
let userId: number;
let seq = 0;

const RECORDER = 'ch_3273801040';
const SERVICE = 3273801040;
const HOUR = 3_600_000;
const START_MS = Date.UTC(2026, 10, 6, 10, 0);
const data = syntheticTs({ seconds: 20, startMs: START_MS });

beforeAll(async () => {
  world = await startWorld();
  url = await mock.start();
  storagePath = join(world.ringRoot, 'server1');
}, 240_000);

afterAll(async () => {
  await mock.stop();
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  mock.reset();
  await rm(storagePath, { recursive: true, force: true });
  await mkdir(storagePath, { recursive: true });
  await rm(world.storageDir, { recursive: true, force: true });
  await mkdir(world.storageDir, { recursive: true });
  await world.db.update(channels).set({ ringStorageId: null });
  // ふだんの試験は待たずに始める（残してから待つ試験は、待ちを入れ直す）
  await writeSetting(world.db, 'keep_copy.start_delay_minutes', 0);
  const [user] = await world.db
    .insert(users)
    .values({ login: 'keeper@example.com', displayName: '残す人' })
    .returning();
  if (user === undefined) throw new Error('準備に失敗した');
  userId = user.id;
});

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );
const media = async (id: number) => {
  const [row] = await world.db.select().from(programMedia).where(eq(programMedia.id, id));
  if (row === undefined) throw new Error('行がない');
  return row;
};
const keepOf = async (programId: number) =>
  (await world.db.select().from(keeps).where(eq(keeps.programId, programId)))[0];
const kinds = async () => (await world.db.select().from(notifications)).map((n) => n.kind).sort();

interface AddOptions {
  status?: 'recording' | 'available' | 'copied' | 'overwritten' | 'detached';
  /** 上書きされる見込みまで（ミリ秒） */
  overwriteIn?: number;
  keep?: 'pending' | 'copying' | 'copied' | 'missed' | 'failed' | null;
  recordId?: number;
  size?: number;
  path?: string;
  dataPath?: string;
}

async function addBroadcast(options: AddOptions = {}) {
  const n = ++seq;
  const programId = 900_000_000_000 + n;
  const recordId = options.recordId ?? 1_790_000_000 + n;
  await world.db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id: programId,
      mirakcProgramId: programId,
      channelId: world.channelId,
      eventId: n,
      startAt: new Date(START_MS),
      endAt: new Date(START_MS + 3_600_000),
      durationMs: 3_600_000,
      name: `番組${n}`,
    });
  const [row] = await world.db
    .insert(programMedia)
    .values(
      await withRecording(world.db, {
        programId,
        kind: 'broadcast',
        status: options.status ?? 'available',
        mirakcRecorder: RECORDER,
        mirakcRecordId: recordId,
        recordedFrom: new Date(START_MS),
        recordedTo: new Date(START_MS + 3_600_000),
        durationMs: 20_000,
        sizeBytes: options.size ?? data.length,
        estimatedOverwriteAt: new Date(Date.now() + (options.overwriteIn ?? 30 * HOUR)),
        ...(options.path === undefined ? {} : { path: options.path }),
        ...(options.dataPath === undefined ? {} : { dataPath: options.dataPath }),
        ...(options.status === 'detached'
          ? { storageId: world.ringId, expiresAt: new Date(Date.now() + 30 * HOUR) }
          : {}),
      }),
    )
    .returning({ id: programMedia.id });
  if (row === undefined) throw new Error('実体を作れなかった');
  if (options.keep !== null) {
    await world.db.insert(keeps).values({
      programId,
      keepBroadcast: true,
      broadcastCopy: options.keep ?? 'pending',
    });
  }
  return { mediaId: row.id, programId, recordId };
}

/** mirakc側の記録（APIとstream）。リングのファイルも置く（ringFilesを渡したとき） */
function addMockRecord(
  recordId: number,
  over: { recording?: boolean; size?: number; duration?: number; startTime?: number } = {},
) {
  const existing = mock.recorders.get(RECORDER);
  const record = {
    id: recordId,
    program: {
      id: recordId,
      eventId: 1,
      serviceId: 1040,
      networkId: 32738,
      startAt: START_MS,
      duration: 20_000,
    },
    startTime: over.startTime ?? START_MS,
    duration: over.duration ?? 20_000,
    size: over.size ?? data.length,
    recording: over.recording ?? false,
  };
  if (existing === undefined) {
    mock.addRecorder({
      name: RECORDER,
      serviceId: 1040,
      networkId: 32738,
      mirakcServiceId: SERVICE,
      records: [record],
    });
  } else {
    existing.records.push(record);
  }
  mock.streams.set(`${RECORDER}/${recordId}`, data);
}

async function writeActiveRing(recordId: number) {
  const { tsFile, dataFile } = ringFilesOf(storagePath, SERVICE);
  const pad = Buffer.alloc(188 * 300);
  await writeFile(tsFile, Buffer.concat([pad, data, Buffer.alloc(188 * 50, 1)]));
  await writeFile(
    dataFile,
    JSON.stringify({
      chunk_size: 1,
      max_chunks: 1,
      records: { [String(recordId)]: { start: { timestamp: START_MS, pos: pad.length } } },
      points: [],
    }),
  );
  await world.db
    .update(channels)
    .set({ ringStorageId: world.ringId })
    .where(eq(channels.id, world.channelId));
  return { tsFile, dataFile };
}

const sync = () =>
  syncKeepCopies(world.deps({ client: createMirakcClient({ baseUrl: url }), mirakcABaseUrl: url }));

const copyDeps = (
  over: { createClient?: (u: string) => MirakcClient; storageGuard?: StorageMarkerGuard } = {},
) => ({
  registry: world.queues.registry,
  config: { archiveRoot: world.archiveRoot, ringRoot: world.ringRoot },
  log: pino({ level: 'silent' }),
  ...over,
});
const job = { id: 'test', attemptsMade: 0 };

async function queuedPayload(mediaId: number): Promise<KeepCopyPayload> {
  const queued = await world.queues.keepCopy.getJob(jobIds.keepCopy(mediaId));
  if (queued === undefined) throw new Error('ジョブが積まれていない');
  return keepCopyPayloadSchema.parse(queued.data);
}

describe('コピーを積む（syncKeepCopies）', () => {
  it('録画が終わった、残した番組の放送画質を積む。優先度は上書きまでの残り時間で、短いほど先', async () => {
    const soon = await addBroadcast({ overwriteIn: 3 * HOUR });
    const later = await addBroadcast({ overwriteIn: 40 * HOUR });
    const summary = await sync();
    expect(summary.enqueued).toBe(2);

    const a = await world.queues.keepCopy.getJob(jobIds.keepCopy(soon.mediaId));
    const b = await world.queues.keepCopy.getJob(jobIds.keepCopy(later.mediaId));
    expect(a?.priority).toBe(3);
    expect(b?.priority).toBe(40);
    const payload = await queuedPayload(soon.mediaId);
    expect(payload).toMatchObject({
      mediaId: soon.mediaId,
      programId: soon.programId,
      source: 'timeshift',
      recorder: RECORDER,
      recordId: soon.recordId,
      expectedSizeBytes: data.length,
      targetStorage: { id: world.archiveId, path: world.storageDir },
    });
    expect(payload.targetRelPath).toMatch(/^日テレ１\/2026\/11\/\d+-\d+-broadcast\.ts$/);
    const [history] = await world.db.select().from(jobs).where(eq(jobs.mediaId, soon.mediaId));
    expect(history).toMatchObject({ kind: 'keep_copy', state: 'queued', priority: 3 });

    // 何度呼んでも二重に積まない
    expect((await sync()).enqueued).toBe(0);
    expect(
      await world.queues.keepCopy.getJobCountByTypes('waiting', 'prioritized', 'delayed'),
    ).toBe(2);
  });

  it('録画中の放送画質は、終わるのを待つ。残していない番組、放送画質を残さない番組、コピー済み・残せなかった番組は積まない', async () => {
    await addBroadcast({ status: 'recording' });
    await addBroadcast({ keep: null });
    await addBroadcast({ keep: 'copied', status: 'copied' });
    await addBroadcast({ keep: 'missed', status: 'overwritten' });
    await addBroadcast({ keep: 'failed' });
    const noBroadcast = await addBroadcast();
    await world.db
      .update(keeps)
      .set({ keepBroadcast: false, broadcastCopy: null })
      .where(eq(keeps.programId, noBroadcast.programId));
    expect((await sync()).enqueued).toBe(0);
  });

  it('同じマシンにリングがあれば、その場所をジョブに載せる。全録から外した局のリングは外した先の場所', async () => {
    const withRing = await addBroadcast();
    const { tsFile, dataFile } = await writeActiveRing(withRing.recordId);
    const gone = await addBroadcast({
      status: 'detached',
      path: join(storagePath, 'orphan', '3273801040.ts.1794000000'),
      dataPath: join(storagePath, 'orphan', '3273801040.json.1794000000'),
    });
    await sync();
    expect((await queuedPayload(withRing.mediaId)).ring).toEqual({ tsFile, dataFile });
    const detached = await queuedPayload(gone.mediaId);
    expect(detached).toMatchObject({
      source: 'detached',
      ring: {
        tsFile: join(storagePath, 'orphan', '3273801040.ts.1794000000'),
        dataFile: join(storagePath, 'orphan', '3273801040.json.1794000000'),
      },
    });
  });

  it('時間がたって残りが短くなれば、優先度を計算し直す', async () => {
    const row = await addBroadcast({ overwriteIn: 30 * HOUR });
    await sync();
    expect((await world.queues.keepCopy.getJob(jobIds.keepCopy(row.mediaId)))?.priority).toBe(30);
    await world.db
      .update(programMedia)
      .set({ estimatedOverwriteAt: new Date(Date.now() + 5 * HOUR) })
      .where(eq(programMedia.id, row.mediaId));
    expect((await sync()).reprioritized).toBe(1);
    expect((await world.queues.keepCopy.getJob(jobIds.keepCopy(row.mediaId)))?.priority).toBe(5);
  });

  it('上書きまで2時間を切ってもコピーが終わっていなければ、番組ごとに1回通知する', async () => {
    await addBroadcast({ overwriteIn: HOUR });
    await addBroadcast({ overwriteIn: 20 * HOUR });
    const first = await sync();
    await sync();
    expect(first.risk).toBe(1);
    expect(await kinds()).toEqual(['keep_copy_risk']);
    const [note] = await world.db.select().from(notifications);
    expect(note?.message).toMatch(/約\d+分後に上書きされます/);
    expect(note?.message).toContain('DR（放送画質）を残す処理は、まだ完了していません');
    expect(note?.message).not.toMatch(/ring|mirakc|keep/i);
  });

  it('録画中でも、上書きまで2時間を切れば通知する（コピーは録画が終わってから）', async () => {
    await addBroadcast({ status: 'recording', overwriteIn: HOUR });
    expect((await sync()).risk).toBe(1);
    expect((await sync()).enqueued).toBe(0);
  });

  it('残すのをやめた番組、放送画質が失われた番組の、待っているコピーは取り下げる', async () => {
    const unkept = await addBroadcast();
    const lost = await addBroadcast();
    const stays = await addBroadcast();
    expect((await sync()).enqueued).toBe(3);

    await world.db.delete(keeps).where(eq(keeps.programId, unkept.programId));
    await world.db
      .update(programMedia)
      .set({ status: 'overwritten' })
      .where(eq(programMedia.id, lost.mediaId));
    await world.db
      .update(keeps)
      .set({ broadcastCopy: 'missed' })
      .where(eq(keeps.programId, lost.programId));

    expect((await sync()).cancelled).toBe(2);
    expect(await world.queues.keepCopy.getJob(jobIds.keepCopy(unkept.mediaId))).toBeUndefined();
    expect(await world.queues.keepCopy.getJob(jobIds.keepCopy(lost.mediaId))).toBeUndefined();
    expect(await world.queues.keepCopy.getJob(jobIds.keepCopy(stays.mediaId))).toBeDefined();
    const history = await world.db.select().from(jobs).where(eq(jobs.mediaId, unkept.mediaId));
    expect(history[0]?.state).toBe('cancelled');
    // もう一度残せば、積み直す
    await world.db.insert(keeps).values({
      programId: unkept.programId,
      keepBroadcast: true,
      broadcastCopy: 'pending',
    });
    expect((await sync()).enqueued).toBe(1);
  });

  it('失敗した印の番組は積み直さない。コピー待ちに戻すと、失敗したジョブを消して積み直す', async () => {
    const row = await addBroadcast();
    await sync();
    // ジョブを最終的な失敗にする
    const failed = new Promise<void>((resolve) => {
      const worker = new Worker(
        queueNames.keepCopy,
        () => Promise.reject(new UnrecoverableError('boom')),
        { connection: world.redis, prefix: BULL_PREFIX },
      );
      worker.on('failed', () => {
        void worker.close().then(() => {
          resolve();
        });
      });
    });
    await failed;
    const stuck = await world.queues.keepCopy.getJob(jobIds.keepCopy(row.mediaId));
    expect(await stuck?.getState()).toBe('failed');

    await world.db
      .update(keeps)
      .set({ broadcastCopy: 'failed' })
      .where(eq(keeps.programId, row.programId));
    expect((await sync()).enqueued).toBe(0);

    await world.db
      .update(keeps)
      .set({ broadcastCopy: 'pending' })
      .where(eq(keeps.programId, row.programId));
    expect((await sync()).enqueued).toBe(1);
    const again = await world.queues.keepCopy.getJob(jobIds.keepCopy(row.mediaId));
    expect(await again?.getState()).not.toBe('failed');
  });
});

describe('コピーする（runKeepCopy）→ 登録する（registerKeepCopy）', () => {
  async function flow(row: { mediaId: number; programId: number }, deps = copyDeps()) {
    await sync();
    const payload = await queuedPayload(row.mediaId);
    const result = await runKeepCopy(deps, payload, job);
    const registered = await world.queues.registry.getJob(jobIds.registryKeepCopy(row.mediaId));
    if (registered === undefined) throw new Error('登録の依頼が積まれていない');
    const message = registryPayloadSchema.parse(registered.data);
    if (message.kind !== 'register-keep-copy') throw new Error('種類が違う');
    await registerKeepCopy(world.deps(), message);
    return { payload, result };
  }

  it('APIから読んでコピーする：コピーは元とバイトが一致し、放送画質の行がcopiedになる（パス、大きさ、保持期間）。番組はcopied', async () => {
    const row = await addBroadcast();
    addMockRecord(row.recordId);
    const { result } = await flow(row);

    const copied = await media(row.mediaId);
    expect(copied).toMatchObject({
      status: 'copied',
      storageId: world.archiveId,
      path: result.path,
      sizeBytes: data.length,
      deletedAt: null,
    });
    expect(result.path.startsWith(`${world.storageDir}/`)).toBe(true);
    expect((await readFile(result.path)).equals(data)).toBe(true);
    // 残すのをやめたあとの保持期間 = 録画の終わり + 局の保持期間（14日）
    // （この試験の記録は20秒。行の録画の終わり（1時間後の仮の値）ではなく、コピーした記録の終わりから数える）
    expect(copied.expiresAt?.getTime()).toBe(START_MS + 20_000 + 14 * DAY);
    expect(copied.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect((await keepOf(row.programId))?.broadcastCopy).toBe('copied');
    expect(
      (await world.db.select().from(storages).where(eq(storages.id, world.archiveId)))[0]
        ?.usedBytes,
    ).toBe(data.length);
    expect(mock.streamRequests).toBe(1);
    // 作業中のファイルは残らない
    expect((await readdir(dirname(result.path))).filter((f) => f.endsWith('.partial'))).toEqual([]);
    const [history] = await world.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.mediaId, row.mediaId), eq(jobs.kind, 'keep_copy')));
    expect(history?.state).toBe('completed');
    // コピーしたDRの、ストーリーボードを作るジョブが積まれる（docs/design/storyboard.md §3）
    const storyboard = await world.queues.storyboard.getJob(jobIds.storyboard(row.mediaId));
    expect(storyboard?.data).toEqual({
      mediaId: row.mediaId,
      kind: 'broadcast',
      path: result.path,
    });
  });

  it('同じマシンにリングがあれば、リングから直接読む（APIのstreamは使わない）', async () => {
    const row = await addBroadcast();
    addMockRecord(row.recordId);
    await writeActiveRing(row.recordId);
    const { result } = await flow(row);
    expect((await readFile(result.path)).equals(data)).toBe(true);
    expect(mock.streamRequests).toBe(0);
    expect(result.metrics.reader).toBe('ring');
  });

  it('全録から外した局のリングからコピーする（mirakcのAPIは使わない）。コピー済みになると、リングの行の場所はarchiveに変わる', async () => {
    const ring = await writeOrphanRing(
      storagePath,
      SERVICE,
      Math.floor(Date.now() / 1000) - 3600,
      [1_790_555_555],
    );
    // 合成のリングは188 × 1000バイトの記録。大きさをそれに合わせる
    const row = await addBroadcast({
      status: 'detached',
      recordId: 1_790_555_555,
      size: 188 * 1000,
      path: ring.tsFile,
      dataPath: ring.dataFile,
    });
    const { result } = await flow(row);
    expect((await readFile(result.path)).length).toBe(188 * 1000);
    const copied = await media(row.mediaId);
    expect(copied).toMatchObject({ status: 'copied', path: result.path, dataPath: null });
    expect(mock.streamRequests).toBe(0);
    // リングは触っていない
    for (const file of ring.files) expect(await exists(file)).toBe(true);
  });

  it('何度登録依頼が届いても同じ結果（重複は何もしない）', async () => {
    const row = await addBroadcast();
    addMockRecord(row.recordId);
    await flow(row);
    const registered = await world.queues.registry.getJob(jobIds.registryKeepCopy(row.mediaId));
    const message = registryPayloadSchema.parse(registered?.data);
    if (message.kind !== 'register-keep-copy') throw new Error('種類が違う');
    expect(await registerKeepCopy(world.deps(), message)).toBe('duplicate');
    expect(
      (await world.db.select().from(storages).where(eq(storages.id, world.archiveId)))[0]
        ?.usedBytes,
    ).toBe(data.length);
  });

  it('記録がまだ書かれている（録画中）ときは、あとでやり直す（試行回数を使わない）', async () => {
    const row = await addBroadcast();
    addMockRecord(row.recordId, { recording: true });
    await sync();
    const payload = await queuedPayload(row.mediaId);
    await expect(runKeepCopy(copyDeps(), payload, job)).rejects.toBeInstanceOf(RetryLater);
    expect((await media(row.mediaId)).status).toBe('available');
  });

  it('保存先の目印がなければ、コピーを始めずにあとでやり直す。何も書かない', async () => {
    const row = await addBroadcast();
    addMockRecord(row.recordId);
    await sync();
    const payload = await queuedPayload(row.mediaId);
    const guard = createStorageMarkerGuard({
      kinds: ['archive'],
      roots: { ring: world.ringRoot, archive: world.archiveRoot, backup: world.base },
      cacheMs: 0,
    });
    const error = await runKeepCopy(copyDeps({ storageGuard: guard }), payload, job).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(RetryLater);
    expect((await readdir(world.storageDir, { recursive: true })).length).toBe(0);
    expect((await media(row.mediaId)).status).toBe('available');
  });

  it('記録がすでにリングから消えていれば、再試行しても同じなので諦める（KEEP_COPY_GONE）', async () => {
    const row = await addBroadcast();
    mock.addRecorder({
      name: RECORDER,
      serviceId: 1040,
      networkId: 32738,
      mirakcServiceId: SERVICE,
      records: [],
    });
    await sync();
    const payload = await queuedPayload(row.mediaId);
    const error = await runKeepCopy(copyDeps(), payload, job).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UnrecoverableError);
    expect((error as Error).message).toContain(KEEP_COPY_GONE);
  });

  it('コピーしている間に記録が上書きされたら、コピーを捨てる（壊れたコピーを残したことにしない）', async () => {
    const row = await addBroadcast();
    addMockRecord(row.recordId);
    await writeActiveRing(row.recordId);
    await sync();
    const payload = await queuedPayload(row.mediaId);
    const real = createMirakcClient({ baseUrl: url });
    let calls = 0;
    const client: MirakcClient = {
      ...real,
      getRecord: async (recorder: string, id: number) => {
        calls += 1;
        // 1回目（始める前）は残っている。2回目（コピーのあと）は上書きされて消えている
        if (calls >= 2) throw new MirakcApiError(404, 'gone');
        return real.getRecord(recorder, id);
      },
    };
    const error = await runKeepCopy(copyDeps({ createClient: () => client }), payload, job).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(UnrecoverableError);
    expect((error as Error).message).toContain(KEEP_COPY_GONE);
    const dir = join(world.storageDir, '日テレ１');
    const files = await readdir(dir, { recursive: true }).catch(() => [] as string[]);
    expect(files.filter((f) => f.endsWith('.ts') || f.endsWith('.partial'))).toEqual([]);
    expect(
      await world.queues.registry.getJob(jobIds.registryKeepCopy(row.mediaId)),
    ).toBeUndefined();
  });

  it('リングの記録の場所がコピーのあとに変わっていたら、上書きされたとみなす', async () => {
    const row = await addBroadcast();
    addMockRecord(row.recordId);
    const ring = await writeActiveRing(row.recordId);
    await sync();
    const payload = await queuedPayload(row.mediaId);
    const real = createMirakcClient({ baseUrl: url });
    const client: MirakcClient = {
      ...real,
      getRecord: async (recorder: string, id: number) => {
        const record = await real.getRecord(recorder, id);
        // コピーの最後の確認の直前に、リングの記録の先頭の位置が動いた
        await writeFile(
          ring.dataFile,
          JSON.stringify({
            records: { [String(row.recordId)]: { start: { timestamp: 1, pos: 0 } } },
          }),
        );
        return record;
      },
    };
    const error = await runKeepCopy(copyDeps({ createClient: () => client }), payload, job).catch(
      (e: unknown) => e,
    );
    expect((error as Error).message).toContain(KEEP_COPY_GONE);
  });

  it('保存先がMIRUNE_ARCHIVE_ROOTの外なら、再試行しても同じなので諦める', async () => {
    const row = await addBroadcast();
    addMockRecord(row.recordId);
    await sync();
    const payload = await queuedPayload(row.mediaId);
    const error = await runKeepCopy(
      copyDeps(),
      { ...payload, targetStorage: { ...payload.targetStorage, path: world.outsideRoot } },
      job,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UnrecoverableError);
    expect(await readdir(world.outsideRoot)).toEqual([]);
  });

  it('映像の形でない中身（同期バイトがない）はコピーとして残さない', async () => {
    const row = await addBroadcast();
    addMockRecord(row.recordId);
    mock.streams.set(`${RECORDER}/${row.recordId}`, Buffer.alloc(data.length, 1));
    await sync();
    const payload = await queuedPayload(row.mediaId);
    await expect(runKeepCopy(copyDeps(), payload, job)).rejects.toThrow('放送の映像の形');
    const files = await readdir(world.storageDir, { recursive: true });
    expect(files.filter((f) => f.endsWith('.ts') || f.endsWith('.partial'))).toEqual([]);
  });
});

describe('最終的な失敗を番組の状態に反映する（mirrorKeepCopyFailure）', () => {
  const fakeJob = (payload: KeepCopyPayload, final: boolean) =>
    ({
      id: `keep-copy-${payload.mediaId}`,
      data: payload,
      attemptsMade: 3,
      getState: () => Promise.resolve(final ? 'failed' : 'delayed'),
    }) as never;

  async function payloadOf(row: { mediaId: number }) {
    await sync();
    return queuedPayload(row.mediaId);
  }

  it('記録がなくなっていたための失敗：放送画質を上書き済みにして、番組は「残せなかった」。通知する', async () => {
    const row = await addBroadcast();
    const payload = await payloadOf(row);
    await mirrorKeepCopyFailure(
      world.deps(),
      fakeJob(payload, true),
      `${KEEP_COPY_GONE}（コピー中）`,
    );
    expect((await media(row.mediaId)).status).toBe('overwritten');
    expect((await keepOf(row.programId))?.broadcastCopy).toBe('missed');
    expect(await kinds()).toEqual(['keep_copy_missed']);
  });

  it('それ以外の失敗：番組は「コピーに失敗」。放送画質は残っているので、行はそのまま。通知する', async () => {
    const row = await addBroadcast();
    const payload = await payloadOf(row);
    await mirrorKeepCopyFailure(world.deps(), fakeJob(payload, true), 'ENOSPC');
    expect((await media(row.mediaId)).status).toBe('available');
    expect((await keepOf(row.programId))?.broadcastCopy).toBe('failed');
    expect(await kinds()).toEqual(['keep_copy_failed']);
    const [history] = await world.db.select().from(jobs).where(eq(jobs.mediaId, row.mediaId));
    expect(history).toMatchObject({ state: 'failed', error: 'ENOSPC' });
    // 失敗の印の番組は積み直さない
    expect((await sync()).enqueued).toBe(0);
  });

  it('再試行が残っている失敗は、番組の状態を変えない', async () => {
    const row = await addBroadcast();
    const payload = await payloadOf(row);
    await mirrorKeepCopyFailure(world.deps(), fakeJob(payload, false), 'timeout');
    expect((await keepOf(row.programId))?.broadcastCopy).toBe('pending');
    expect(await kinds()).toEqual([]);
  });
});

describe('突き合わせ（reconcile）との連携', () => {
  it('コピーする前に記録が上書きされたら、番組は「残せなかった」に変わり、通知する', async () => {
    const row = await addBroadcast();
    // mirakcの記録に、この記録はもうない
    mock.addRecorder({
      name: RECORDER,
      serviceId: 1040,
      networkId: 32738,
      mirakcServiceId: SERVICE,
      records: [],
    });
    // 記録の一覧が0件のときは、0件が続いてから上書きとみなす
    const client = createMirakcClient({ baseUrl: url });
    await reconcileRecorder(world.deps({ client }), RECORDER);
    const later = new Date(Date.now() + EMPTY_RING_CONFIRM_MS);
    await reconcileRecorder(world.deps({ client, now: () => later }), RECORDER);
    expect((await media(row.mediaId)).status).toBe('overwritten');
    expect((await keepOf(row.programId))?.broadcastCopy).toBe('missed');
    expect(await kinds()).toEqual(['keep_copy_missed']);
  });

  it('コピー済みの放送画質は、突き合わせで戻らない。変換がまだなら、コピー済みでも変換を積む', async () => {
    const row = await addBroadcast({
      status: 'copied',
      keep: 'copied',
      path: join(world.storageDir, 'x.ts'),
    });
    addMockRecord(row.recordId);
    await world.db.update(programs).set({ name: '番組' }).where(eq(programs.id, row.programId));
    const deps = world.deps({ client: createMirakcClient({ baseUrl: url }), mirakcABaseUrl: url });
    await reconcileAll(deps);
    expect((await media(row.mediaId)).status).toBe('copied');
    const converted = await world.db
      .select({ id: programMedia.id })
      .from(programMedia)
      .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
      .where(and(eq(programMedia.kind, 'converted'), eq(recordings.mirakcRecordId, row.recordId)));
    expect(converted).toHaveLength(1);
  });

  it('コピーを削除したあと、リングにまだ記録があれば、また再生できる状態（available）に戻る', async () => {
    const copyPath = join(world.storageDir, 'y.ts');
    await writeFile(copyPath, data);
    const row = await addBroadcast({ status: 'overwritten', keep: null, recordId: 1_790_000_900 });
    await world.db
      .update(programMedia)
      .set({ deletedAt: new Date(), path: null, storageId: null })
      .where(eq(programMedia.id, row.mediaId));
    addMockRecord(1_790_000_900);
    await reconcileRecorder(world.deps({ client: createMirakcClient({ baseUrl: url }) }), RECORDER);
    expect(await media(row.mediaId)).toMatchObject({ status: 'available', deletedAt: null });
  });
});

describe('残すのをやめたあとの扱い（自動削除）', () => {
  async function copiedRow(over: { keep: 'copied' | null; expiresIn: number; path?: string }) {
    const path = over.path ?? join(world.storageDir, `copy-${++seq}.ts`);
    await writeFile(path, data);
    const row = await addBroadcast({ status: 'copied', keep: over.keep, path });
    await world.db
      .update(programMedia)
      .set({
        storageId: world.archiveId,
        expiresAt: new Date(Date.now() + over.expiresIn),
        sizeBytes: 5 * GB,
      })
      .where(eq(programMedia.id, row.mediaId));
    return { ...row, path };
  }

  it('残している番組のコピーは、保持期間を過ぎても削除しない', async () => {
    const kept = await copiedRow({ keep: 'copied', expiresIn: -DAY });
    await runRetention(world.deps(), 'maintenance');
    expect(await exists(kept.path)).toBe(true);
    expect((await media(kept.mediaId)).status).toBe('copied');
  });

  it('残すのをやめたコピーは、すぐには削除しない（保持期間の中）。保持期間を過ぎたら削除する（ファイルを消し、行はパスを外して上書き済み）', async () => {
    const released = await copiedRow({ keep: 'copied', expiresIn: 5 * DAY });
    await world.db.delete(keeps).where(eq(keeps.programId, released.programId));
    // 解き直して置き換えたコピーには、暗号のままの元が隣に残っている。コピーと一緒に削除する
    await writeFile(`${released.path}.scrambled.bak`, 'x');
    await runRetention(world.deps(), 'maintenance');
    expect(await exists(released.path)).toBe(true);
    expect(await exists(`${released.path}.scrambled.bak`)).toBe(true);
    expect((await media(released.mediaId)).status).toBe('copied');

    await world.db
      .update(programMedia)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(programMedia.id, released.mediaId));
    await runRetention(world.deps(), 'maintenance');
    expect(await exists(released.path)).toBe(false);
    expect(await exists(`${released.path}.scrambled.bak`)).toBe(false);
    expect(await media(released.mediaId)).toMatchObject({
      status: 'overwritten',
      path: null,
      storageId: null,
    });
    expect((await media(released.mediaId)).deletedAt).not.toBeNull();
  });

  it('空き容量が足りないときは、同じ番組に変換済みがあるコピーを、古い変換済みより先に削除する。変換済みのない番組のコピーは古い順', async () => {
    const copy = await copiedRow({ keep: null, expiresIn: 5 * DAY });
    const own = join(world.storageDir, `own-${copy.programId}.ts`);
    await writeFile(own, data);
    await world.db.insert(programMedia).values({
      programId: copy.programId,
      recordingId: (await media(copy.mediaId)).recordingId,
      kind: 'converted',
      status: 'ready',
      quality: 'high',
      storageId: world.archiveId,
      path: own,
      sizeBytes: 1 * GB,
      recordedFrom: new Date(START_MS),
      expiresAt: new Date(Date.now() + 5 * DAY),
    });
    const converted = await world.addConverted({
      sizeBytes: 5 * GB,
      quality: 'long',
      recordedFrom: new Date(START_MS - 10 * DAY),
      expiresAt: new Date(Date.now() + 5 * DAY),
    });
    await runRetention(world.deps(), 'capacity', {
      measure: () =>
        Promise.resolve({
          capacity: { freeBytes: 1 * GB, totalBytes: 100 * GB },
          source: 'filesystem',
        }),
    });
    expect(await exists(copy.path)).toBe(false);
    expect(await exists(own)).toBe(true);
    expect(await exists(converted.path)).toBe(true);
  });

  it('変換済みのない番組のコピーは先にせず、古い変換済みから削除する（DRのまま残す方式の古い順）', async () => {
    const drOnly = await copiedRow({ keep: null, expiresIn: 5 * DAY });
    const converted = await world.addConverted({
      sizeBytes: 5 * GB,
      quality: 'high',
      recordedFrom: new Date(START_MS - 10 * DAY),
      expiresAt: new Date(Date.now() + 5 * DAY),
    });
    await runRetention(world.deps(), 'capacity', {
      measure: () =>
        Promise.resolve({
          capacity: { freeBytes: 1 * GB, totalBytes: 100 * GB },
          source: 'filesystem',
        }),
    });
    expect(await exists(converted.path)).toBe(false);
    expect(await exists(drOnly.path)).toBe(true);
  });

  it('archiveの外を指すコピーは削除せず、そのままにする', async () => {
    const outside = join(world.outsideRoot, 'precious.ts');
    const row = await copiedRow({ keep: null, expiresIn: -DAY, path: outside });
    await runRetention(world.deps(), 'maintenance');
    expect(await exists(outside)).toBe(true);
    expect((await media(row.mediaId)).status).toBe('copied');
    expect(await kinds()).toContain('retention_path_rejected');
  });
});

/** 実行中のまま止めておくジョブ（encoderの代わり）。releaseで終える */
function holdJobs(result: unknown = { held: true }, progress?: number) {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started: () => void = () => undefined;
  const active = new Promise<void>((resolve) => {
    started = resolve;
  });
  const worker = new Worker(
    queueNames.keepCopy,
    async (job) => {
      if (progress !== undefined) await job.updateProgress({ percent: progress });
      started();
      await gate;
      return result;
    },
    { connection: world.redis, prefix: BULL_PREFIX },
  );
  return {
    active,
    release: () => {
      release();
    },
    close: () => worker.close(),
  };
}

const agoMinutes = (minutes: number) => new Date(Date.now() - minutes * 60_000);
const setKeptAt = (programId: number, at: Date) =>
  world.db.update(keeps).set({ createdAt: at }).where(eq(keeps.programId, programId));

describe('残してから始めるまで待つ（すぐ「やめる」を押されることがある）', () => {
  beforeEach(async () => {
    await writeSetting(world.db, 'keep_copy.start_delay_minutes', 5);
  });

  it('待つ時間が過ぎるまでは積まない。過ぎるころに呼ぶ合図を積み、過ぎたら積む', async () => {
    const row = await addBroadcast();
    expect(await sync()).toMatchObject({ enqueued: 0, waiting: 1 });
    expect(await world.queues.keepCopy.getJob(jobIds.keepCopy(row.mediaId))).toBeUndefined();
    const wake = await world.queues.reconcile.getJob(jobIds.keepCopyWake);
    expect(wake?.opts.delay).toBeGreaterThan(4 * 60_000);
    expect(wake?.opts.delay).toBeLessThan(5 * 60_000 + 5_000);
    // 状態は待ち（準備中）のまま
    expect((await keepOf(row.programId))?.broadcastCopy).toBe('pending');

    await setKeptAt(row.programId, agoMinutes(6));
    expect(await sync()).toMatchObject({ enqueued: 1, waiting: 0 });
  });

  it('待つ間に「やめる」と、コピーは始めない', async () => {
    const row = await addBroadcast();
    await sync();
    await world.db.delete(keeps).where(eq(keeps.programId, row.programId));
    await setKeptAt(row.programId, agoMinutes(6)); // 行はない（効かない）
    expect(await sync()).toMatchObject({ enqueued: 0, waiting: 0 });
    expect(
      await world.queues.keepCopy.getJobCountByTypes('waiting', 'prioritized', 'delayed', 'active'),
    ).toBe(0);
    expect(await world.db.select().from(jobs)).toEqual([]);
  });

  it('上書きまでの残り時間が短い（6時間未満）番組は、待たずに始める', async () => {
    const urgent = await addBroadcast({ overwriteIn: 3 * HOUR });
    const calm = await addBroadcast({ overwriteIn: 30 * HOUR });
    expect(await sync()).toMatchObject({ enqueued: 1, waiting: 1 });
    expect(await world.queues.keepCopy.getJob(jobIds.keepCopy(urgent.mediaId))).toBeDefined();
    expect(await world.queues.keepCopy.getJob(jobIds.keepCopy(calm.mediaId))).toBeUndefined();
  });

  it('待ち時間は設定で変えられる（0なら待たない）', async () => {
    await writeSetting(world.db, 'keep_copy.start_delay_minutes', 0);
    await addBroadcast();
    expect((await sync()).enqueued).toBe(1);
  });

  it('押し直し：「やめる」→「残す」を繰り返しても、同じ番組のコピーは1本だけ走る（待ちはやり直し）', async () => {
    const row = await addBroadcast();
    await setKeptAt(row.programId, agoMinutes(6));
    expect((await sync()).enqueued).toBe(1);

    // やめる：待っているジョブを取り下げる
    await world.db.delete(keeps).where(eq(keeps.programId, row.programId));
    expect((await sync()).cancelled).toBe(1);
    // また残す：残した時刻が新しいので、また待つ
    expect((await insertKeep(world.db, { programId: row.programId, userId })).broadcastCopy).toBe(
      'pending',
    );
    expect(await sync()).toMatchObject({ enqueued: 0, waiting: 1 });
    // やめる・残すを何度か押しても
    await world.db.delete(keeps).where(eq(keeps.programId, row.programId));
    await insertKeep(world.db, { programId: row.programId, userId });
    await sync();
    expect(
      await world.queues.keepCopy.getJobCountByTypes('waiting', 'prioritized', 'delayed', 'active'),
    ).toBe(0);

    await setKeptAt(row.programId, agoMinutes(6));
    expect((await sync()).enqueued).toBe(1);
    expect((await sync()).enqueued).toBe(0);
    expect(
      await world.queues.keepCopy.getJobCountByTypes('waiting', 'prioritized', 'delayed', 'active'),
    ).toBe(1);
  });
});

describe('途中でやめる（実行中のコピーを止めて、書きかけを消す）', () => {
  it('実行中に「やめる」と、止める合図を出し、履歴は取り下げにする。待っているジョブは外すだけ', async () => {
    const row = await addBroadcast();
    await sync();
    const held = holdJobs();
    await held.active;
    try {
      await world.db.delete(keeps).where(eq(keeps.programId, row.programId));
      expect((await sync()).cancelled).toBe(1);
      expect(await world.redis.exists(redisKeys.keepCopyCancel(row.mediaId))).toBe(1);
      const [history] = await world.db.select().from(jobs).where(eq(jobs.mediaId, row.mediaId));
      expect(history?.state).toBe('cancelled');
    } finally {
      held.release();
      await held.close();
    }
  });

  it('止められたあとに、また残されたら、止める合図を消して積み直す（止められたジョブは使い回さない）', async () => {
    const row = await addBroadcast();
    await sync();
    const held = holdJobs({ cancelled: true });
    await held.active;
    await world.db.delete(keeps).where(eq(keeps.programId, row.programId));
    await sync();
    held.release();
    await held.close();
    // ジョブは「止められた」と返して終わっている
    await waitFor(async () => {
      const done = await world.queues.keepCopy.getJob(jobIds.keepCopy(row.mediaId));
      return (await done?.getState()) === 'completed';
    });
    await insertKeep(world.db, { programId: row.programId, userId });
    await setKeptAt(row.programId, agoMinutes(6));
    expect((await sync()).enqueued).toBe(1);
    expect(await world.redis.exists(redisKeys.keepCopyCancel(row.mediaId))).toBe(0);
    const fresh = await world.queues.keepCopy.getJob(jobIds.keepCopy(row.mediaId));
    expect(await fresh?.getState()).not.toBe('completed');
  });

  it('コピー中の止め方：止める合図で、読み書きをやめ、書きかけのファイルを消し、何も登録しない', async () => {
    const row = await addBroadcast();
    addMockRecord(row.recordId);
    await sync();
    const payload = await queuedPayload(row.mediaId);
    // 途中で止まる（終わらない）配信元
    let closed = false;
    const slow = createServer((_request, response) => {
      response.writeHead(200);
      response.write(data.subarray(0, 188 * 10));
      response.on('close', () => {
        closed = true;
      });
    });
    await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve));
    const slowUrl = `http://127.0.0.1:${(slow.address() as AddressInfo).port}/`;
    // 記録の情報はmockのmirakc、読み出しの本体だけ止まる配信元に向ける
    const client: MirakcClient = {
      ...createMirakcClient({ baseUrl: url }),
      recordStreamUrl: () => new URL(slowUrl),
    };
    const startedAt = Date.now();
    let flag = false;
    setTimeout(() => {
      flag = true;
    }, 300);
    try {
      const error = await runKeepCopy(
        { ...copyDeps({ createClient: () => client }), isCancelled: () => Promise.resolve(flag) },
        payload,
        job,
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(KeepCopyCancelled);
      expect(Date.now() - startedAt).toBeLessThan(5_000);
      const files = await readdir(world.storageDir, { recursive: true });
      expect(files.filter((f) => f.endsWith('.ts') || f.endsWith('.partial'))).toEqual([]);
      expect(
        await world.queues.registry.getJob(jobIds.registryKeepCopy(row.mediaId)),
      ).toBeUndefined();
      await waitFor(() => Promise.resolve(closed));
    } finally {
      slow.closeAllConnections();
      await new Promise((resolve) => slow.close(resolve));
    }
  });

  it('始める前から止める合図が出ていれば、何も作らずに止まる', async () => {
    const row = await addBroadcast();
    addMockRecord(row.recordId);
    await sync();
    const payload = await queuedPayload(row.mediaId);
    const error = await runKeepCopy(
      { ...copyDeps(), isCancelled: () => Promise.resolve(true) },
      payload,
      job,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(KeepCopyCancelled);
    expect(mock.streamRequests).toBe(0);
  });
});

describe('進み具合（待ち → 進行中 → 完了）をkeepsに持つ', () => {
  it('ジョブが動き出すと進行中、進み具合が届くと % を更新する', { timeout: 30_000 }, async () => {
    const row = await addBroadcast();
    await sync();
    const mirror = startKeepCopyMirror(
      world.deps({ client: createMirakcClient({ baseUrl: url }), mirakcABaseUrl: url }),
      world.redis,
    );
    await mirror.ready;
    const held = holdJobs({ held: true }, 42);
    try {
      await waitFor(async () => {
        const keep = await keepOf(row.programId);
        return keep?.broadcastCopy === 'copying' && keep.broadcastCopyPercent === 42;
      });
    } finally {
      held.release();
      await held.close();
      await mirror.stop();
    }
  });

  it('進行中の印なのに実行中のジョブがなければ（workerが落ちた）、待ちに戻す。元が残っている間は進行中の印を保つ', async () => {
    const row = await addBroadcast({ keep: 'copying' });
    await world.db
      .update(keeps)
      .set({ broadcastCopyPercent: 30 })
      .where(eq(keeps.programId, row.programId));
    await sync();
    expect(await keepOf(row.programId)).toMatchObject({
      broadcastCopy: 'pending',
      broadcastCopyPercent: null,
    });
  });

  it('完了すると進み具合を消す。上書きされると「残せなかった」', async () => {
    const row = await addBroadcast({ keep: 'copying' });
    await world.db
      .update(keeps)
      .set({ broadcastCopyPercent: 80 })
      .where(eq(keeps.programId, row.programId));
    addMockRecord(row.recordId);
    await sync();
    // この番組はcopyingのまま（実行中のジョブがなければpendingに戻る）ので、完了の登録でcopiedになる
    const payload = await queuedPayload(row.mediaId);
    await runKeepCopy(copyDeps(), payload, job);
    const registered = await world.queues.registry.getJob(jobIds.registryKeepCopy(row.mediaId));
    const message = registryPayloadSchema.parse(registered?.data);
    if (message.kind !== 'register-keep-copy') throw new Error('種類が違う');
    await registerKeepCopy(world.deps(), message);
    expect(await keepOf(row.programId)).toMatchObject({
      broadcastCopy: 'copied',
      broadcastCopyPercent: null,
    });
  });
});

describe('残したものの使い回し', () => {
  it('コピーが終わったあと「やめる」→「残す」としても、コピー済みのファイルを使い直す（コピーし直さない）', async () => {
    const path = join(world.storageDir, 'reuse-broadcast.ts');
    await writeFile(path, data);
    const row = await addBroadcast({ status: 'copied', keep: 'copied', path });
    await world.db
      .update(programMedia)
      .set({ storageId: world.archiveId, expiresAt: new Date(Date.now() + 5 * DAY) })
      .where(eq(programMedia.id, row.mediaId));
    await writeSetting(world.db, 'keep_copy.start_delay_minutes', 5);

    await world.db.delete(keeps).where(eq(keeps.programId, row.programId));
    const again = await insertKeep(world.db, { programId: row.programId, userId });
    expect(again.broadcastCopy).toBe('copied');
    expect(await sync()).toMatchObject({ enqueued: 0, waiting: 0 });
    expect(
      await world.queues.keepCopy.getJobCountByTypes('waiting', 'prioritized', 'delayed', 'active'),
    ).toBe(0);
    expect(await exists(path)).toBe(true);
    expect((await media(row.mediaId)).status).toBe('copied');
    expect((await keepOf(row.programId))?.broadcastCopy).toBe('copied');
  });

  it('保持期間のルールで削除されたあとに残し直したら、放送画質は上書き済みなら「残せなかった」', async () => {
    const row = await addBroadcast({ status: 'overwritten', keep: null });
    expect((await insertKeep(world.db, { programId: row.programId, userId })).broadcastCopy).toBe(
      'missed',
    );
  });
});

describe('落ちたときに残った書きかけ', () => {
  it('古い書きかけ（コピー・変換の結果の移動・解き直したDRの置き換えの*.partial）だけを削除する。新しいもの、ほかのファイル、保存先の外は触らない', async () => {
    const dir = join(world.storageDir, '日テレ１', '2026', '11');
    await mkdir(dir, { recursive: true });
    const old = join(dir, '1-2-broadcast.ts.partial');
    const moved = join(dir, '5-6.ts.partial');
    const decoded = join(dir, '10-11.ts.decoded.partial');
    const fresh = join(dir, '3-4-broadcast.ts.partial');
    const done = join(dir, '7-8-broadcast.ts');
    const outside = join(world.outsideRoot, '9-9-broadcast.ts.partial');
    for (const file of [old, moved, decoded, fresh, done, outside]) await writeFile(file, 'x');
    const longAgo = new Date(Date.now() - 2 * DAY);
    for (const file of [old, moved, decoded, done, outside]) await utimes(file, longAgo, longAgo);

    expect(await sweepStalePartialCopies(world.deps())).toBe(3);
    for (const file of [old, moved, decoded]) expect(await exists(file)).toBe(false);
    for (const file of [fresh, done, outside]) expect(await exists(file)).toBe(true);
  });
});

describe('コピー済みの行の大きさ・長さ（録画中の古い値、リングの頭が削られた縮んだ値を残さない）', () => {
  /** 番組を20秒（記録の長さと同じ）にする。途中までの記録の判定が、この試験の主題でないようにする */
  const shortProgram = (programId: number) =>
    world.db
      .update(programs)
      .set({ endAt: new Date(START_MS + 20_000), durationMs: 20_000 })
      .where(eq(programs.id, programId));
  const reconcileDeps = () =>
    world.deps({ client: createMirakcClient({ baseUrl: url }), mirakcABaseUrl: url });

  it('録画中に残した番組：録画が終わるまでコピーを始めず、終わってからのコピーの完了で、確定した大きさ・長さ・記録の範囲が行に書かれる', async () => {
    const row = await addBroadcast({ status: 'recording' });
    await shortProgram(row.programId);
    // 録画中の古い値（始まりのころ）
    await world.db
      .update(programMedia)
      .set({ sizeBytes: 1000, durationMs: 5000, recordedTo: new Date(START_MS + 5000) })
      .where(eq(programMedia.id, row.mediaId));
    addMockRecord(row.recordId, { recording: true, size: 1000, duration: 5000 });
    await sync();
    expect(await world.queues.keepCopy.getJob(jobIds.keepCopy(row.mediaId))).toBeUndefined();

    // 録画が終わった：突き合わせが行をavailableにし、コピーが積まれる
    const recorder = mock.recorders.get(RECORDER);
    const record = recorder?.records[0];
    if (record === undefined) throw new Error('記録がない');
    record.recording = false;
    record.size = data.length;
    record.duration = 20_000;
    mock.streams.set(`${RECORDER}/${row.recordId}`, data);
    await reconcileRecorder(reconcileDeps(), RECORDER);
    expect((await media(row.mediaId)).status).toBe('available');

    await sync();
    const payload = await queuedPayload(row.mediaId);
    await runKeepCopy(copyDeps(), payload, job);
    const registered = await world.queues.registry.getJob(jobIds.registryKeepCopy(row.mediaId));
    const message = registryPayloadSchema.parse(registered?.data);
    if (message.kind !== 'register-keep-copy') throw new Error('種類が違う');
    expect(message.result.record).toEqual({ startMs: START_MS, durationMs: 20_000 });
    await registerKeepCopy(world.deps(), message);

    expect(await media(row.mediaId)).toMatchObject({
      status: 'copied',
      sizeBytes: data.length,
      durationMs: 20_000,
      isPartial: false,
    });
    const copied = await media(row.mediaId);
    expect(copied.recordedFrom?.getTime()).toBe(START_MS);
    expect(copied.recordedTo?.getTime()).toBe(START_MS + 20_000);
  });

  it('コピーの完了のとき、行に残っていた古い値（録画中の大きさ・長さ）は、コピーした記録の値で置き換わる', async () => {
    const row = await addBroadcast();
    await shortProgram(row.programId);
    await world.db
      .update(programMedia)
      .set({
        sizeBytes: 154_009_600,
        durationMs: 83_181,
        recordedTo: new Date(START_MS + 83_181),
        isPartial: true,
      })
      .where(eq(programMedia.id, row.mediaId));
    addMockRecord(row.recordId);
    await sync();
    await runKeepCopy(copyDeps(), await queuedPayload(row.mediaId), job);
    const registered = await world.queues.registry.getJob(jobIds.registryKeepCopy(row.mediaId));
    const message = registryPayloadSchema.parse(registered?.data);
    if (message.kind !== 'register-keep-copy') throw new Error('種類が違う');
    await registerKeepCopy(world.deps(), message);
    expect(await media(row.mediaId)).toMatchObject({
      status: 'copied',
      sizeBytes: data.length,
      durationMs: 20_000,
      isPartial: false,
    });
  });

  it('コピーしたあとに、リングが上書きされて記録が縮んでも（mirakcのsize・duration・開始が変わる）、突き合わせはコピー済みの行を書き換えない', async () => {
    const row = await addBroadcast();
    await shortProgram(row.programId);
    addMockRecord(row.recordId);
    await sync();
    await runKeepCopy(copyDeps(), await queuedPayload(row.mediaId), job);
    const registered = await world.queues.registry.getJob(jobIds.registryKeepCopy(row.mediaId));
    const message = registryPayloadSchema.parse(registered?.data);
    if (message.kind !== 'register-keep-copy') throw new Error('種類が違う');
    await registerKeepCopy(world.deps(), message);
    const before = await media(row.mediaId);

    // リングの頭が削られて、記録が最後の1チャンクだけになった
    const record = mock.recorders.get(RECORDER)?.records[0];
    if (record === undefined) throw new Error('記録がない');
    record.startTime = START_MS + 18_000;
    record.duration = 2_000;
    record.size = 188 * 100;
    await reconcileAll(reconcileDeps());

    const after = await media(row.mediaId);
    expect(after).toMatchObject({
      status: 'copied',
      sizeBytes: before.sizeBytes,
      durationMs: before.durationMs,
      isPartial: false,
    });
    expect(after.recordedTo?.getTime()).toBe(before.recordedTo?.getTime());
    expect(after.estimatedOverwriteAt?.getTime()).toBe(before.estimatedOverwriteAt?.getTime());
    expect(after.sizeBytes).toBe(data.length);
  });

  it('まだコピーしていない行（available）は、これまでどおり記録の値に追従する', async () => {
    const row = await addBroadcast({ keep: null });
    addMockRecord(row.recordId, { size: 188 * 100, duration: 2_000 });
    await reconcileAll(reconcileDeps());
    expect(await media(row.mediaId)).toMatchObject({ sizeBytes: 188 * 100, durationMs: 2_000 });
  });

  describe('古いバージョンが書いた行の修復（repairCopiedMedia）', () => {
    async function staleCopied(over: { fileBytes?: Buffer | null } = {}) {
      const path = join(world.storageDir, `stale-${String(++seq)}-broadcast.ts`);
      const file = over.fileBytes === undefined ? data : over.fileBytes;
      if (file !== null) await writeFile(path, file);
      const row = await addBroadcast({ status: 'copied', keep: 'copied', path });
      await shortProgram(row.programId);
      await world.db
        .update(programMedia)
        .set({
          storageId: world.archiveId,
          sizeBytes: 154_009_600,
          durationMs: 83_181,
          isPartial: true,
          recordedTo: new Date(START_MS + 20_000),
        })
        .where(eq(programMedia.id, row.mediaId));
      return { ...row, path };
    }

    it('行の大きさがファイルと違えば、ファイルの大きさと、記録の始まりから終わりまでの長さに直す', async () => {
      const row = await staleCopied();
      expect(await repairCopiedMedia(world.deps())).toBe(1);
      expect(await media(row.mediaId)).toMatchObject({
        status: 'copied',
        sizeBytes: data.length,
        durationMs: 20_000,
        isPartial: false,
      });
      // 直したあとは、何もしない
      expect(await repairCopiedMedia(world.deps())).toBe(0);
    });

    it('突き合わせ（reconcileAll）の中で直る。配備すれば、既にある行が直る', async () => {
      const row = await staleCopied();
      addMockRecord(row.recordId, {
        size: 188 * 100,
        duration: 2_000,
        startTime: START_MS + 18_000,
      });
      await reconcileAll(reconcileDeps());
      expect(await media(row.mediaId)).toMatchObject({
        sizeBytes: data.length,
        durationMs: 20_000,
        isPartial: false,
      });
    });

    it('大きさが合っている行、ファイルが見えない行は触らない', async () => {
      const ok = await staleCopied();
      await world.db
        .update(programMedia)
        .set({ sizeBytes: data.length, durationMs: 1234 })
        .where(eq(programMedia.id, ok.mediaId));
      const missing = await staleCopied({ fileBytes: null });
      expect(await repairCopiedMedia(world.deps())).toBe(0);
      expect((await media(ok.mediaId)).durationMs).toBe(1234);
      expect((await media(missing.mediaId)).sizeBytes).toBe(154_009_600);
    });
  });
});

describe('DR（放送画質）のまま残す設定（store.mode = dr。docs/design/dr-store.md §2.2）', () => {
  const reconcile = () =>
    reconcileAll(world.deps({ client: createMirakcClient({ baseUrl: url }), mirakcABaseUrl: url }));
  const convertedOf = (mediaId: number) =>
    world.db
      .select({ id: programMedia.id })
      .from(programMedia)
      .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
      .where(
        and(
          eq(programMedia.kind, 'converted'),
          eq(
            recordings.id,
            world.db
              .select({ id: programMedia.recordingId })
              .from(programMedia)
              .where(eq(programMedia.id, mediaId)),
          ),
        ),
      );

  it('番組の終わりに、変換は積まず、残していない番組のDRをコピーに積む。コピーのあとは期限（保持期間）つきのcopiedになる', async () => {
    await writeSetting(world.db, 'store.mode', 'dr');
    const row = await addBroadcast({ keep: null });
    addMockRecord(row.recordId);
    await reconcile();
    expect(await convertedOf(row.mediaId)).toHaveLength(0);
    expect(await media(row.mediaId)).toMatchObject({
      convertSkipReason: 'dr_store',
      storeCopy: null,
    });

    const summary = await sync();
    expect(summary.enqueued).toBe(1);
    const payload = await queuedPayload(row.mediaId);
    const result = await runKeepCopy(copyDeps(), payload, job);
    const registered = await world.queues.registry.getJob(jobIds.registryKeepCopy(row.mediaId));
    const message = registryPayloadSchema.parse(registered?.data);
    if (message.kind !== 'register-keep-copy') throw new Error('種類が違う');
    await registerKeepCopy(world.deps(), message);

    const copied = await media(row.mediaId);
    expect(copied).toMatchObject({ status: 'copied', path: result.path, storeCopy: null });
    expect(copied.expiresAt?.getTime()).toBe(START_MS + 20_000 + 14 * DAY);
    // 変換しないので、受信の状態はコピーのときに数えた値を残す
    expect(result.errors).toBeDefined();
    expect(copied).toMatchObject({
      sourceTei: result.errors?.tei,
      sourceCcErrors: result.errors?.ccErrors,
      sourceScrambled: result.errors?.scrambled,
    });
    // 残した番組ではないので、keepsの行は作らない
    expect(await keepOf(row.programId)).toBeUndefined();
    // コピーが済んだら、もう積まない
    expect((await sync()).enqueued).toBe(0);
  });

  it('DRのまま残す番組は、コピーの登録のときに「毎回残す」と自動で残すのルールを当てる（変換済みの登録を通らないため）', async () => {
    await writeSetting(world.db, 'store.mode', 'dr');
    const register = async (mediaId: number) =>
      registerKeepCopy(world.deps(), {
        kind: 'register-keep-copy',
        mediaId,
        result: {
          storageId: world.archiveId,
          path: join(world.storageDir, `dr-${mediaId}.ts`),
          sizeBytes: data.length,
          sha256: null,
          metrics: {},
        },
      });
    // 毎回残すシリーズの番組
    const always = await addBroadcast({ keep: null });
    const [seriesRow] = await world.db
      .insert(series)
      .values({
        key: `eit:${always.programId}`,
        name: 'シリーズ',
        channelId: world.channelId,
        basis: 'eit_series',
      })
      .returning({ id: series.id });
    if (seriesRow === undefined) throw new Error('準備に失敗した');
    await world.db
      .update(programs)
      .set({ seriesId: seriesRow.id, seriesBasis: 'eit_series' })
      .where(eq(programs.id, always.programId));
    await world.db.insert(seriesRules).values({ seriesId: seriesRow.id, userId });
    // 自動で残すルールに当たる番組
    const auto = await addBroadcast({ keep: null });
    await world.db
      .update(programs)
      .set({ name: '自動で残す番組' })
      .where(eq(programs.id, auto.programId));
    // ルールを作る前に終わった番組には効かせないので、番組より前に作ったルールにする
    await world.db.insert(qualityRules).values({
      priority: 1,
      matchKind: 'keyword',
      pattern: '自動で残す',
      autoKeep: true,
      createdAt: new Date(START_MS - DAY),
    });
    // どちらでもない番組
    const plain = await addBroadcast({ keep: null });
    for (const row of [always, auto, plain]) {
      await world.db
        .update(programMedia)
        .set({ convertSkipReason: 'dr_store' })
        .where(eq(programMedia.id, row.mediaId));
      expect(await register(row.mediaId)).toBe('registered');
    }

    const owners = async (programId: number) =>
      (await world.db.select().from(keepOwners).where(eq(keepOwners.programId, programId))).map(
        (o) => o.userId,
      );
    // 毎回残す：残した人の「残す」になり、コピー済みなので、DRを残す処理は完了（copied）
    expect(await keepOf(always.programId)).toMatchObject({ broadcastCopy: 'copied' });
    expect(await owners(always.programId)).toEqual([userId]);
    // 自動で残す：共通の「残す」（持ち主の行はuser_idがnull）
    expect(await keepOf(auto.programId)).toBeDefined();
    expect(await owners(auto.programId)).toEqual([null]);
    expect(await keepOf(plain.programId)).toBeUndefined();
  });

  it('変換して残す設定（convert）では、変換を積み、残していない番組のコピーは積まない', async () => {
    const row = await addBroadcast({ keep: null });
    addMockRecord(row.recordId);
    await reconcile();
    expect(await convertedOf(row.mediaId)).toHaveLength(1);
    expect((await media(row.mediaId)).convertSkipReason).toBeNull();
    expect((await sync()).enqueued).toBe(0);
  });

  it('残した番組は、同じジョブ（keep-copy-<行の番号>）で1回だけコピーする。「残す」と二重にならない', async () => {
    await writeSetting(world.db, 'store.mode', 'dr');
    const row = await addBroadcast({ keep: 'pending' });
    addMockRecord(row.recordId);
    await reconcile();
    expect((await sync()).enqueued).toBe(1);
    expect((await sync()).enqueued).toBe(0);
    expect(
      await world.queues.keepCopy.getJobCountByTypes('waiting', 'prioritized', 'delayed'),
    ).toBe(1);
  });

  it('変換済みのある番組（切り替えの前に変換した番組）と、DRのまま残す設定でない間のdr_storeの行は、コピーしない', async () => {
    await writeSetting(world.db, 'store.mode', 'dr');
    const done = await addBroadcast({ keep: null });
    await world.db
      .update(programMedia)
      .set({ convertSkipReason: 'dr_store' })
      .where(eq(programMedia.id, done.mediaId));
    await world.db.insert(programMedia).values({
      programId: done.programId,
      recordingId: (await media(done.mediaId)).recordingId,
      kind: 'converted',
      status: 'ready',
      quality: 'standard',
    });
    expect((await sync()).enqueued).toBe(0);

    const other = await addBroadcast({ keep: null });
    await world.db
      .update(programMedia)
      .set({ convertSkipReason: 'dr_store' })
      .where(eq(programMedia.id, other.mediaId));
    expect((await sync()).enqueued).toBe(1);
    await world.queues.keepCopy.obliterate({ force: true });
    await writeSetting(world.db, 'store.mode', 'convert');
    expect((await sync()).enqueued).toBe(0);
  });

  it('コピー中・失敗・上書きされた、の状態を行（store_copy）に持つ。失敗した番組は積み直さない', async () => {
    await writeSetting(world.db, 'store.mode', 'dr');
    const row = await addBroadcast({ keep: null });
    await world.db
      .update(programMedia)
      .set({ convertSkipReason: 'dr_store' })
      .where(eq(programMedia.id, row.mediaId));
    await sync();
    const payload = await queuedPayload(row.mediaId);
    const fake = (final: boolean) =>
      ({
        id: `keep-copy-${row.mediaId}`,
        data: payload,
        attemptsMade: 3,
        getState: () => Promise.resolve(final ? 'failed' : 'delayed'),
      }) as never;
    await mirrorKeepCopyFailure(world.deps(), fake(false), 'timeout');
    expect((await media(row.mediaId)).storeCopy).toBe('pending');
    await mirrorKeepCopyFailure(world.deps(), fake(true), 'ENOSPC');
    expect((await media(row.mediaId)).storeCopy).toBe('failed');
    expect(await kinds()).toEqual([]);
    await world.queues.keepCopy.obliterate({ force: true });
    expect((await sync()).enqueued).toBe(0);

    const gone = await addBroadcast({ keep: null });
    await world.db
      .update(programMedia)
      .set({ convertSkipReason: 'dr_store' })
      .where(eq(programMedia.id, gone.mediaId));
    await sync();
    await mirrorKeepCopyFailure(
      world.deps(),
      { ...(fake(true) as object), data: await queuedPayload(gone.mediaId) } as never,
      KEEP_COPY_GONE,
    );
    expect(await media(gone.mediaId)).toMatchObject({ status: 'overwritten', storeCopy: 'missed' });
  });

  it('DRのまま残す設定に変えたあと、変換して残す設定に戻しても、コピーしたDRは変換しない（D6）', async () => {
    const row = await addBroadcast({
      status: 'copied',
      keep: null,
      path: join(world.storageDir, 'dr.ts'),
    });
    addMockRecord(row.recordId);
    await world.db
      .update(programMedia)
      .set({ convertSkipReason: 'dr_store' })
      .where(eq(programMedia.id, row.mediaId));
    await reconcile();
    expect(await convertedOf(row.mediaId)).toHaveLength(0);
  });

  describe('切り替えのとき（§6）', () => {
    const convertedRow = async (mediaId: number) => {
      const [row] = await world.db
        .select()
        .from(programMedia)
        .where(
          and(
            eq(programMedia.kind, 'converted'),
            eq(programMedia.recordingId, (await media(mediaId)).recordingId),
          ),
        );
      return row;
    };

    it('変換 → DRのまま：変換待ちは取り下げ（取り消し）、DRをコピーの対象にする。戻すと変換待ちに戻る', async () => {
      const row = await addBroadcast({ keep: null });
      addMockRecord(row.recordId);
      await reconcile();
      expect((await convertedRow(row.mediaId))?.status).toBe('queued');

      await writeSetting(world.db, 'store.mode', 'dr');
      await reconcile();
      expect((await convertedRow(row.mediaId))?.status).toBe('cancelled');
      expect((await media(row.mediaId)).convertSkipReason).toBe('dr_store');
      const converts = await world.queues.convert.getJobCountByTypes('waiting', 'prioritized');
      const urgent = await world.queues.convertUrgent.getJobCountByTypes('waiting', 'prioritized');
      expect(converts + urgent).toBe(0);
      expect((await sync()).enqueued).toBe(1);

      // 戻す：コピーの待ちは取り下げ、変換待ちに戻す（積むのは同じ突き合わせのsyncQueuedJobs）
      await writeSetting(world.db, 'store.mode', 'convert');
      await reconcile();
      expect((await convertedRow(row.mediaId))?.status).toBe('queued');
      expect(await media(row.mediaId)).toMatchObject({ convertSkipReason: null, storeCopy: null });
      expect((await sync()).cancelled).toBe(1);
      expect(
        await world.queues.keepCopy.getJobCountByTypes('waiting', 'prioritized', 'delayed'),
      ).toBe(0);
    });

    it('DRのまま → 変換：コピー中の番組は変換を積まない（コピーを最後まで行う）', async () => {
      await writeSetting(world.db, 'store.mode', 'dr');
      const row = await addBroadcast({ keep: null });
      addMockRecord(row.recordId);
      await reconcile();
      await world.db
        .update(programMedia)
        .set({ storeCopy: 'copying' })
        .where(eq(programMedia.id, row.mediaId));
      await writeSetting(world.db, 'store.mode', 'convert');
      await reconcile();
      expect(await convertedRow(row.mediaId)).toBeUndefined();
      // 変換して残す設定の間も、コピー中の番組はコピーの対象に残る（取り下げない）
      expect((await sync()).cancelled).toBe(0);
    });

    it('予約で録ったDRの変換待ちを取り下げたら、期限を変換済みの保持期間にする', async () => {
      const path = join(world.storageDir, `rec-${++seq}.ts`);
      await writeFile(path, data);
      const row = await addBroadcast({ keep: null, path });
      const recordedTo = new Date(START_MS + 3_600_000);
      await world.db
        .update(programMedia)
        .set({
          status: 'recorded',
          storageId: world.archiveId,
          expiresAt: new Date(recordedTo.getTime() + 2 * DAY),
        })
        .where(eq(programMedia.id, row.mediaId));
      const { recordingId } = await media(row.mediaId);
      await world.db.insert(programMedia).values({
        programId: row.programId,
        recordingId,
        kind: 'converted',
        status: 'queued',
        quality: 'standard',
        // 短い録画は変換の対象外（取り下げの理由がDRのまま残すにならない）なので、番組の長さにする
        durationMs: 3_600_000,
      });
      await writeSetting(world.db, 'store.mode', 'dr');
      await reconcile();
      expect((await convertedRow(row.mediaId))?.status).toBe('cancelled');
      const dr = await media(row.mediaId);
      expect(dr.convertSkipReason).toBe('dr_store');
      expect(dr.expiresAt?.getTime()).toBe(recordedTo.getTime() + 14 * DAY);
    });
  });

  describe('通知（局ごとに束ねる。§2.3の4）', () => {
    const dr = async (options: AddOptions = {}) => {
      const row = await addBroadcast({ keep: null, ...options });
      await world.db
        .update(programMedia)
        .set({ convertSkipReason: 'dr_store' })
        .where(eq(programMedia.id, row.mediaId));
      return row;
    };
    const byKind = async (kind: string) =>
      (await world.db.select().from(notifications)).filter((row) => row.kind === kind);

    it('上書きまで2時間を切ってもコピーが済んでいない番組を、局ごとに1件にまとめて知らせる', async () => {
      await writeSetting(world.db, 'store.mode', 'dr');
      await dr({ overwriteIn: HOUR });
      await dr({ overwriteIn: 1.5 * HOUR });
      await dr({ overwriteIn: 30 * HOUR });
      await sync();
      const rows = await byKind('dr_store_risk');
      expect(rows).toHaveLength(1);
      expect(rows[0]?.message).toContain('あと2時間以内に上書きされる番組が2本あります');
      // 続く間はクールダウン（30分）で出し直さない
      await sync();
      expect(await byKind('dr_store_risk')).toHaveLength(1);
    });

    it('コピーする前に上書きされた番組は「残せなかった」にして、局ごとにまとめて1回知らせる', async () => {
      await writeSetting(world.db, 'store.mode', 'dr');
      const a = await dr({ status: 'overwritten' });
      const b = await dr({ status: 'overwritten' });
      await sync();
      expect((await media(a.mediaId)).storeCopy).toBe('missed');
      expect((await media(b.mediaId)).storeCopy).toBe('missed');
      const rows = await byKind('dr_store_missed');
      expect(rows).toHaveLength(1);
      expect(rows[0]?.message).toContain('番組2本は、DR（放送画質）を残す前に上書きされました');
      await world.redis.del(redisKeys.notifyCooldown('dr_store_missed:' + String(world.channelId)));
      await sync();
      expect(await byKind('dr_store_missed')).toHaveLength(1);
    });

    it('規定回数失敗した番組は、次の突き合わせで局ごとにまとめて知らせる。残した番組は番組ごとの通知のまま', async () => {
      await writeSetting(world.db, 'store.mode', 'dr');
      const row = await dr();
      await sync();
      const payload = await queuedPayload(row.mediaId);
      await mirrorKeepCopyFailure(
        world.deps(),
        {
          id: `keep-copy-${row.mediaId}`,
          data: payload,
          attemptsMade: 3,
          getState: () => Promise.resolve('failed'),
        } as never,
        'ENOSPC',
      );
      expect(await byKind('dr_store_failed')).toHaveLength(0);
      await world.queues.keepCopy.obliterate({ force: true });
      await sync();
      const rows = await byKind('dr_store_failed');
      expect(rows).toHaveLength(1);
      expect(rows[0]?.message).toContain('番組1本のDR（放送画質）を残すことができませんでした');
    });
  });

  describe('全録の書き込みの遅れの印（§2.3の2）', () => {
    it('印がある間は、コピーを始めずにあとへ回す', async () => {
      const row = await addBroadcast({ keep: null });
      addMockRecord(row.recordId);
      await writeSetting(world.db, 'store.mode', 'dr');
      await reconcile();
      await sync();
      const payload = await queuedPayload(row.mediaId);
      await expect(
        runKeepCopy({ ...copyDeps(), isHeld: () => Promise.resolve(true) }, payload, job),
      ).rejects.toBeInstanceOf(RetryLater);
    });

    it('コピー中に印が立ったら、読み書きを止めて待ち、印が消えたら続けて完了する', async () => {
      const row = await addBroadcast({ keep: null });
      addMockRecord(row.recordId);
      await writeSetting(world.db, 'store.mode', 'dr');
      await reconcile();
      await sync();
      const payload = await queuedPayload(row.mediaId);
      // 始める前の確かめは通し、コピー中の2回は印あり、そのあとは印なし
      let calls = 0;
      const isHeld = () => {
        calls += 1;
        return Promise.resolve(calls === 2 || calls === 3);
      };
      const started = Date.now();
      const result = await runKeepCopy({ ...copyDeps(), isHeld }, payload, job);
      expect(result.sizeBytes).toBe(data.length);
      expect(calls).toBeGreaterThanOrEqual(3);
      expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
    });
  });

  it('予約で録ったDR（dr_store）は、変換済みを待たず、期限を過ぎたら自動削除が消す', async () => {
    const make = async (reason: 'dr_store' | null) => {
      const path = join(world.storageDir, `rec-${++seq}.ts`);
      await writeFile(path, data);
      const row = await addBroadcast({ keep: null, path });
      await world.db
        .update(programMedia)
        .set({
          status: 'recorded',
          storageId: world.archiveId,
          convertSkipReason: reason,
          expiresAt: new Date(Date.now() - DAY),
          sizeBytes: GB,
        })
        .where(eq(programMedia.id, row.mediaId));
      return { ...row, path };
    };
    const dr = await make('dr_store');
    const waiting = await make(null);
    await runRetention(world.deps(), 'maintenance');
    expect(await exists(dr.path)).toBe(false);
    expect(await exists(waiting.path)).toBe(true);
  });
});

async function waitFor(check: () => Promise<boolean>, what = '条件'): Promise<void> {
  const limit = Date.now() + 15_000;
  while (Date.now() < limit) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`待っても起きなかった：${what}`);
}
