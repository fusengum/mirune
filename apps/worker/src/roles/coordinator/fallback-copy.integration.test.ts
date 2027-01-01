import { mkdir, rm } from 'node:fs/promises';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  channels,
  insertKeep,
  jobs,
  notifications,
  programMedia,
  programs,
  writeSetting,
} from '@mirune/shared/db';
import { UNDECODED_SOURCE_REASON } from '@mirune/shared/domain';
import { createMirakcClient } from '@mirune/shared/mirakc';
import {
  KEEP_COPY_GONE,
  type KeepCopyPayload,
  jobIds,
  keepCopyPayloadSchema,
  registryPayloadSchema,
} from '@mirune/shared/queue';
import { withRecording } from '@mirune/shared/testing';
import { pino } from 'pino';
import { runKeepCopy } from '../../jobs/keep-copy';
import { MockMirakc } from '../../testing/mock-mirakc';
import { syntheticTs } from '../../testing/ts-time-fixture';
import { DAY, type World, startWorld } from '../../testing/world';
import { mirrorFailure } from './jobs-mirror';
import { mirrorKeepCopyFailure, registerKeepCopy, syncKeepCopies } from './keep-copy';
import { registerConverted } from './registry';

/*
 * 変換が最後まで失敗した番組のDR（放送画質）を、自動で保存先へコピーして残す（docs/design/convert-failed-dr.md）。
 * 印（fallback_copy_at）は突き合わせの1か所（markFallbackCopies）が付け、コピーは「残した番組」と同じkeep-copyの道を通る。
 */

let world: World;
const mock = new MockMirakc();
let url: string;
let seq = 0;

const RECORDER = 'ch_3273801040';
const SERVICE = 3273801040;
const HOUR = 3_600_000;
const START_MS = Date.UTC(2026, 10, 6, 10, 0);
const data = syntheticTs({ seconds: 20, startMs: START_MS });

beforeAll(async () => {
  world = await startWorld();
  url = await mock.start();
}, 240_000);

afterAll(async () => {
  await mock.stop();
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  mock.reset();
  await rm(world.storageDir, { recursive: true, force: true });
  await mkdir(world.storageDir, { recursive: true });
  await world.db.update(channels).set({ ringStorageId: null });
  await writeSetting(world.db, 'keep_copy.start_delay_minutes', 0);
});

const media = async (id: number) => {
  const [row] = await world.db.select().from(programMedia).where(eq(programMedia.id, id));
  if (row === undefined) throw new Error('行がない');
  return row;
};
const kinds = async () => (await world.db.select().from(notifications)).map((n) => n.kind).sort();
const sync = () =>
  syncKeepCopies(world.deps({ client: createMirakcClient({ baseUrl: url }), mirakcABaseUrl: url }));

interface AddOptions {
  /** 変換の行の状態。nullなら変換の行を作らない（変換しない番組） */
  convert?: 'failed' | 'cancelled' | 'queued' | 'encoding' | 'ready' | null;
  /** 変換ジョブの試行の回数とエラー。なければ変換ジョブを作らない */
  job?: { attempt: number; error: string | null };
  drStatus?: 'available' | 'overwritten' | 'detached' | 'copied';
  /** 上書きされる見込みまで（ミリ秒） */
  overwriteIn?: number;
}

/** 録画1つ：DR（放送画質）の行と、変換の行（同じ録画） */
async function add(options: AddOptions = {}) {
  const n = ++seq;
  const programId = 910_000_000_000 + n;
  const recordId = 1_791_000_000 + n;
  await world.db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id: programId,
      mirakcProgramId: programId,
      channelId: world.channelId,
      eventId: n,
      startAt: new Date(START_MS),
      endAt: new Date(START_MS + HOUR),
      durationMs: HOUR,
      name: `失敗の番組${n}`,
    });
  const shared = {
    programId,
    mirakcRecorder: RECORDER,
    mirakcRecordId: recordId,
    recordedFrom: new Date(START_MS),
    recordedTo: new Date(START_MS + HOUR),
  };
  const [dr] = await world.db
    .insert(programMedia)
    .values(
      await withRecording(world.db, {
        ...shared,
        kind: 'broadcast',
        status: options.drStatus ?? 'available',
        durationMs: 20_000,
        sizeBytes: data.length,
        estimatedOverwriteAt: new Date(Date.now() + (options.overwriteIn ?? 20 * HOUR)),
      }),
    )
    .returning({ id: programMedia.id });
  if (dr === undefined) throw new Error('DRの行を作れなかった');
  let convertedId: number | null = null;
  if (options.convert !== null) {
    const [converted] = await world.db
      .insert(programMedia)
      .values(
        await withRecording(world.db, {
          ...shared,
          kind: 'converted',
          status: options.convert ?? 'failed',
        }),
      )
      .returning({ id: programMedia.id });
    convertedId = converted?.id ?? null;
    if (convertedId !== null && options.job !== undefined) {
      await world.db.insert(jobs).values({
        kind: 'convert',
        programId,
        mediaId: convertedId,
        queue: 'convert',
        bullmqJobId: `convert-${convertedId}`,
        state: options.convert === 'failed' ? 'failed' : 'queued',
        attempt: options.job.attempt,
        error: options.job.error,
      });
    }
  }
  return { drId: dr.id, convertedId, programId, recordId };
}

function addMockRecord(recordId: number) {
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
    startTime: START_MS,
    duration: 20_000,
    size: data.length,
    recording: false,
  };
  const existing = mock.recorders.get(RECORDER);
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

const copyDeps = () => ({
  registry: world.queues.registry,
  config: { archiveRoot: world.archiveRoot, ringRoot: world.ringRoot },
  log: pino({ level: 'silent' }),
});

async function queuedPayload(mediaId: number): Promise<KeepCopyPayload> {
  const queued = await world.queues.keepCopy.getJob(jobIds.keepCopy(mediaId));
  if (queued === undefined) throw new Error('ジョブが積まれていない');
  return keepCopyPayloadSchema.parse(queued.data);
}

const fakeJob = (payload: KeepCopyPayload) =>
  ({
    id: `keep-copy-${payload.mediaId}`,
    data: payload,
    attemptsMade: 3,
    getState: () => Promise.resolve('failed'),
  }) as never;

describe('印とコピー（対象と時間）', () => {
  it('最終失敗の変換：印を付け、同じ突き合わせでコピーを積む。コピーして登録すると、DRは保存先に残り、変換済みと同じ保持期間で消える', async () => {
    const row = await add();
    addMockRecord(row.recordId);
    const summary = await sync();
    expect(summary.enqueued).toBe(1);
    const marked = await media(row.drId);
    expect(marked.fallbackCopyAt).not.toBeNull();
    expect(marked.storeCopy).toBe('pending');

    const result = await runKeepCopy(copyDeps(), await queuedPayload(row.drId), {
      id: 'test',
      attemptsMade: 0,
    });
    const registered = await world.queues.registry.getJob(jobIds.registryKeepCopy(row.drId));
    const message = registryPayloadSchema.parse(registered?.data);
    if (message.kind !== 'register-keep-copy') throw new Error('種類が違う');
    await registerKeepCopy(world.deps(), message);

    const copied = await media(row.drId);
    expect(copied).toMatchObject({ status: 'copied', path: result.path, storeCopy: null });
    // 印は、コピーのあとも残る（画面の文と、変換が済んだときの扱いが読む）
    expect(copied.fallbackCopyAt).not.toBeNull();
    // 期限は変換済みと同じ：録画の終わり + 局の保持期間（14日）
    expect(copied.expiresAt?.getTime()).toBe(START_MS + 20_000 + 14 * DAY);
    // 同じ番組を2重にコピーしない（もう候補ではない）
    expect((await sync()).enqueued).toBe(0);
  });

  it('対象にしない：取り消した変換、変換の行がない番組（変換しない）、失敗していない遅れ', async () => {
    const cancelled = await add({ convert: 'cancelled' });
    const none = await add({ convert: null });
    // 上書きまで1時間でも、1度も失敗していない変換は対象にしない
    const late = await add({ convert: 'queued', overwriteIn: HOUR });
    const lateStarted = await add({
      convert: 'encoding',
      overwriteIn: HOUR,
      job: { attempt: 1, error: null },
    });
    await sync();
    for (const row of [cancelled, none, late, lateStarted]) {
      const dr = await media(row.drId);
      expect(dr.fallbackCopyAt).toBeNull();
      expect(dr.storeCopy).toBeNull();
    }
    expect((await world.queues.keepCopy.getJobs(['waiting', 'prioritized'])).length).toBe(0);
  });

  it('対象にしない：暗号を解除できていない録画（最終失敗でも先回りでも）', async () => {
    const error = `${UNDECODED_SOURCE_REASON}（暗号のまま）`;
    const final = await add({ job: { attempt: 3, error } });
    const ahead = await add({
      convert: 'queued',
      overwriteIn: HOUR,
      job: { attempt: 1, error },
    });
    await sync();
    expect((await media(final.drId)).fallbackCopyAt).toBeNull();
    expect((await media(ahead.drId)).fallbackCopyAt).toBeNull();
  });

  it('対象にしない：DRがすでに上書きされた失敗', async () => {
    const gone = await add({ drStatus: 'overwritten' });
    await sync();
    expect((await media(gone.drId)).fallbackCopyAt).toBeNull();
    expect(await kinds()).toEqual([]);
  });

  it('先回り：1回でも失敗した変換が、上書きまで2時間を切ったら、最終失敗を待たずにコピーを始める。3時間先なら待つ', async () => {
    const soon = await add({
      convert: 'queued',
      overwriteIn: 1.5 * HOUR,
      job: { attempt: 1, error: 'エンコーダーが止まった' },
    });
    const later = await add({
      convert: 'queued',
      overwriteIn: 3 * HOUR,
      job: { attempt: 1, error: 'エンコーダーが止まった' },
    });
    addMockRecord(soon.recordId);
    await sync();
    expect((await media(soon.drId)).fallbackCopyAt).not.toBeNull();
    expect((await media(later.drId)).fallbackCopyAt).toBeNull();
    expect(await world.queues.keepCopy.getJob(jobIds.keepCopy(soon.drId))).toBeDefined();
  });

  it('残すのをやめても、印がある間はコピーを止めない', async () => {
    const row = await add();
    await insertKeep(world.db, { programId: row.programId, userId: null });
    await sync();
    expect((await media(row.drId)).fallbackCopyAt).not.toBeNull();
    expect((await world.queues.keepCopy.getJobs(['waiting', 'prioritized'])).length).toBe(1);
    // 残すのをやめた（keepsの行がなくなる）
    await world.db.execute(sql`truncate table keep_owners, keeps cascade`);
    const summary = await sync();
    expect(summary.cancelled).toBe(0);
    expect(await world.queues.keepCopy.getJob(jobIds.keepCopy(row.drId))).toBeDefined();
  });
});

describe('コピーの失敗と上書き', () => {
  it('コピー前に上書きされた：残せなかった（missed）にして、通知を1回だけ出す', async () => {
    const row = await add();
    await sync();
    expect((await media(row.drId)).storeCopy).toBe('pending');
    await world.db
      .update(programMedia)
      .set({ status: 'overwritten' })
      .where(eq(programMedia.id, row.drId));
    await sync();
    await sync();
    expect((await media(row.drId)).storeCopy).toBe('missed');
    expect(await kinds()).toEqual(['fallback_copy_missed']);
    const [note] = await world.db.select().from(notifications);
    expect(note?.message).toBe(
      `「失敗の番組${seq}」のDR（放送画質）は、残す前に上書きされました。番組を残すことができませんでした。`,
    );
  });

  it('コピーのジョブが記録の消失を見つけた：上書き済み、残せなかった、通知', async () => {
    const row = await add();
    await sync();
    await mirrorKeepCopyFailure(
      world.deps(),
      fakeJob(await queuedPayload(row.drId)),
      `${KEEP_COPY_GONE}（コピー中）`,
    );
    expect(await media(row.drId)).toMatchObject({ status: 'overwritten', storeCopy: 'missed' });
    expect(await kinds()).toEqual(['fallback_copy_missed']);
  });

  it('規定回数失敗した：失敗にして、上書きまでの時間を添えて通知する。積み直さない', async () => {
    const row = await add({ overwriteIn: 4.2 * HOUR });
    await sync();
    await mirrorKeepCopyFailure(world.deps(), fakeJob(await queuedPayload(row.drId)), 'ENOSPC');
    expect((await media(row.drId)).storeCopy).toBe('failed');
    expect(await kinds()).toEqual(['fallback_copy_failed']);
    const [note] = await world.db.select().from(notifications);
    expect(note?.message).toContain(
      '約5時間後に上書きされます。保存先の空き容量と接続を確認してください。',
    );
    expect((await sync()).enqueued).toBe(0);
  });

  it('残した番組のコピーの失敗は、残した番組の通知のみ（2重に出さない）', async () => {
    const row = await add();
    await insertKeep(world.db, { programId: row.programId, userId: null });
    await sync();
    await mirrorKeepCopyFailure(world.deps(), fakeJob(await queuedPayload(row.drId)), 'ENOSPC');
    expect(await kinds()).toEqual(['keep_copy_failed']);
  });
});

describe('あとで変換できたとき（registerConverted）', () => {
  const register = (mediaId: number) =>
    registerConverted(world.deps(), {
      kind: 'register-converted',
      mediaId,
      result: {
        storageId: world.archiveId,
        path: `${world.storageDir}/x-${mediaId}.ts`,
        sizeBytes: 1_000_000,
        durationMs: 3_500_000,
        probe: null,
        sha256: null,
        thumbnailPath: null,
        sourceTei: 0,
        sourceCcErrors: 0,
        metrics: {},
      },
    });

  /** 変換の代わりにコピーされたDR（copied）と、変換のやり直し（queued）を作る */
  async function copiedFallback() {
    const row = await add();
    const expiresAt = new Date(Date.now() + 10 * DAY);
    await world.db
      .update(programMedia)
      .set({ status: 'copied', fallbackCopyAt: new Date(), expiresAt, path: '/x/dr.ts' })
      .where(eq(programMedia.id, row.drId));
    await world.db
      .update(programMedia)
      .set({ status: 'queued' })
      .where(eq(programMedia.id, row.convertedId ?? 0));
    return { ...row, expiresAt };
  }

  it('残していない番組：DRの期限を今にして、印を消す（次の自動削除が消す）', async () => {
    const row = await copiedFallback();
    const before = Date.now();
    expect(await register(row.convertedId ?? 0)).toBe('registered');
    const dr = await media(row.drId);
    expect(dr.fallbackCopyAt).toBeNull();
    expect(dr.expiresAt?.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(dr.expiresAt?.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it('残している番組：期限は変えず、印のみ消す', async () => {
    const row = await copiedFallback();
    await insertKeep(world.db, { programId: row.programId, userId: null });
    await register(row.convertedId ?? 0);
    const dr = await media(row.drId);
    expect(dr.fallbackCopyAt).toBeNull();
    expect(dr.expiresAt?.getTime()).toBe(row.expiresAt.getTime());
  });

  it('まだコピーしていない（先回りの印）：印とコピーの状態を消す。コピーは取り下げられる', async () => {
    const row = await add({
      convert: 'queued',
      overwriteIn: HOUR,
      job: { attempt: 1, error: '失敗' },
    });
    await sync();
    expect((await media(row.drId)).fallbackCopyAt).not.toBeNull();
    await register(row.convertedId ?? 0);
    expect(await media(row.drId)).toMatchObject({
      fallbackCopyAt: null,
      storeCopy: null,
      status: 'available',
    });
    const summary = await sync();
    expect(summary.cancelled).toBe(1);
  });
});

describe('変換の最終失敗の通知（mirrorFailure）', () => {
  const failJob = (row: { convertedId: number | null; programId: number }) =>
    ({
      id: `convert-${row.convertedId}`,
      data: { mediaId: row.convertedId, programId: row.programId },
      attemptsMade: 3,
      getState: () => Promise.resolve('failed'),
    }) as never;

  const messageOf = async () => (await world.db.select().from(notifications))[0]?.message;

  it('DRがこれから残る：「自動で残します」と添え、突き合わせの合図を出す', async () => {
    const row = await add({ convert: 'encoding' });
    await mirrorFailure(world.deps(), failJob(row), 'エンコーダーが止まった');
    expect(await messageOf()).toBe(
      `「失敗の番組${seq}」の変換に失敗しました。DR（放送画質）を自動で残します。`,
    );
    expect(await world.queues.reconcile.getJob(jobIds.reconcile(null))).toBeDefined();
    // 合図を受けた突き合わせで印が付く
    await sync();
    expect((await media(row.drId)).fallbackCopyAt).not.toBeNull();
  });

  it('DRがすでに保存先にある：「残っています」。もう上書きされている：残せなかったと伝える', async () => {
    const kept = await add({ convert: 'encoding', drStatus: 'copied' });
    await mirrorFailure(world.deps(), failJob(kept), '失敗');
    expect(await messageOf()).toContain('DR（放送画質）は残っています。');
    await world.db.delete(notifications);
    const gone = await add({ convert: 'encoding', drStatus: 'overwritten' });
    await mirrorFailure(world.deps(), failJob(gone), '失敗');
    expect(await messageOf()).toContain(
      'すでに上書きされていたため、番組を残すことができませんでした。',
    );
  });
});
