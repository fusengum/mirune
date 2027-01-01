import { fileURLToPath } from 'node:url';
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
  workers,
} from '@mirune/shared/db';
import { loadConvertStatus, readProgress } from './convert-status';
import { waitingReason } from './convert-status-messages';
import { reviveConvertStatus, toWire } from './processing-status-wire';
import { type TestService, startTestPostgres, withRecording } from '@mirune/shared/testing';

/* 処理の状況の変換の区画：変換中の進み具合、変換待ちの数と先頭、最近完了した変換、失敗の数（本物のPostgres） */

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
// 日本時間の12時
const NOON_JST = new Date('2026-11-08T03:00:00Z');

type ConvertedStatus =
  'queued' | 'extracting' | 'encoding' | 'verifying' | 'ready' | 'failed' | 'cancelled';

interface JobSeed {
  state?: 'queued' | 'active' | 'completed';
  priority?: number;
  workerId?: number;
  metrics?: unknown;
  finishedAt?: Date;
}

/** 変換の行（status）と、その仕事（jobs）を作る。放送画質の行は失敗の数え方のために作る */
async function add(
  id: number,
  status: ConvertedStatus,
  job: JobSeed | null,
  options: { broadcast?: boolean; name?: string } = {},
): Promise<number> {
  await db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id,
      mirakcProgramId: id,
      channelId,
      eventId: id % 65536,
      startAt: new Date(start + id * 60_000),
      endAt: new Date(start + id * 60_000 + 30 * 60_000),
      durationMs: 30 * 60_000,
      name: options.name ?? `番組${id}`,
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
  if (options.broadcast === true) {
    await db.insert(programMedia).values(
      await withRecording(db, {
        programId: id,
        kind: 'broadcast',
        status: 'available',
        estimatedOverwriteAt: new Date(start + 86_400_000),
        ...record,
      }),
    );
  }
  if (job !== null) {
    await db.insert(jobs).values({
      kind: 'convert',
      programId: id,
      mediaId: media.id,
      queue: (job.priority ?? 10) <= 1 ? 'convert-urgent' : 'convert',
      bullmqJobId: `convert-${media.id}`,
      state: job.state ?? 'queued',
      priority: job.priority ?? 10,
      workerId: job.workerId ?? null,
      metrics: job.metrics ?? null,
      finishedAt: job.finishedAt ?? null,
    });
  }
  // 同じ記録の行を同じ録画に結ぶ（録画の番号は、書く側が付ける）
  return media.id;
}

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  await seed(db);
  const [storage] = await db
    .insert(storages)
    .values({ name: 'cs', kind: 'archive', path: '/srv/mirune/archive/cs' })
    .returning({ id: storages.id });
  const [channel] = await db
    .insert(channels)
    .values({
      networkId: 32736,
      serviceId: 1072,
      mirakcServiceId: 3273601072,
      name: '状況の局',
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

describe('readProgress', () => {
  it('変換中の進み具合を読む。完了後の記録や空はnull', () => {
    expect(readProgress({ progress: { percent: 41.5, etaSec: 90, at: 'x' } })).toEqual({
      percent: 41.5,
      etaSec: 90,
    });
    expect(readProgress({ progress: { percent: null, etaSec: null } })).toEqual({
      percent: null,
      etaSec: null,
    });
    expect(readProgress({ totalSeconds: 120, stageSeconds: {} })).toBeNull();
    expect(readProgress(null)).toBeNull();
    expect(
      readProgress({ progress: { percent: 12, etaSec: null, at: 'x', redecoding: true } }),
    ).toEqual({ percent: 12, etaSec: null, redecoding: true });
  });
});

describe('処理の状況の変換の区画', () => {
  it('何もなければ、すべて空', async () => {
    const status = await loadConvertStatus(db, NOON_JST);
    expect(status).toMatchObject({
      active: [],
      queuedCount: 0,
      queuedUrgentCount: 0,
      queuedTop: [],
      recent: [],
      failedCount: 0,
      machines: [],
      hour: 12,
    });
  });

  it('変換中は段階と進み具合、待ちは数と先頭（急ぎが先）、完了は新しい順、失敗はDRが残るもののみ数える', async () => {
    const [worker] = await db
      .insert(workers)
      .values({
        name: 'server1',
        roles: ['coordinator', 'encoder'],
        flavor: 'nvidia',
        concurrency: 2,
        encodeWindowStart: 1,
        encodeWindowEnd: 7,
        lastHeartbeatAt: new Date(NOON_JST.getTime() - 30_000),
        status: 'online',
      })
      .returning({ id: workers.id });
    if (worker === undefined) throw new Error('workerを作れなかった');

    // 変換中：変換（進み具合つき）、切り出し、確認
    await add(
      200,
      'encoding',
      {
        state: 'active',
        workerId: worker.id,
        metrics: { progress: { percent: 41.5, etaSec: 540, at: NOON_JST.toISOString() } },
      },
      { name: '変換中の番組' },
    );
    await add(201, 'extracting', {
      state: 'active',
      metrics: { progress: { percent: null, etaSec: null } },
    });
    await add(202, 'verifying', { state: 'active' });
    // 変換の始まり（割合なし）
    await add(203, 'encoding', {
      state: 'active',
      metrics: { progress: { percent: null, etaSec: null } },
    });
    // 切り出し：割合と残りの目安を読む。済んだあと（100）は元の映像を確認している間
    await add(
      204,
      'extracting',
      { state: 'active', metrics: { progress: { percent: 37.5, etaSec: 80 } } },
      { name: '切り出し中の番組' },
    );
    await add(
      205,
      'extracting',
      { state: 'active', metrics: { progress: { percent: 100, etaSec: null } } },
      { name: '元の映像を確認中の番組' },
    );

    // 待ち：古い順の優先度（大きい数ほど後）、急ぎ（1）、残した番組（0）、仕事がまだない行
    await add(210, 'queued', { priority: 340 }, { name: '古い番組' });
    await add(211, 'queued', { priority: 1 }, { name: '上書き間近' });
    await add(212, 'queued', { priority: 0 }, { name: '残した番組' });
    await add(213, 'queued', { priority: 330 }, { name: 'やや新しい番組' });
    await add(214, 'queued', null, { name: '仕事のない行' });
    await add(215, 'queued', { priority: 2 }, { name: '半日以内に上書き' });
    await add(216, 'queued', { priority: 320 }, { name: '6番目' });

    // 完了：新しい順
    await add(
      220,
      'ready',
      {
        state: 'completed',
        finishedAt: new Date(NOON_JST.getTime() - 3_600_000),
        metrics: { totalSeconds: 200 },
      },
      { name: '一時間前に完了' },
    );
    await add(
      221,
      'ready',
      {
        state: 'completed',
        finishedAt: new Date(NOON_JST.getTime() - 600_000),
        metrics: { totalSeconds: 3_900 },
      },
      { name: '十分前に完了' },
    );

    // 失敗：DRが残っているもののみ
    await add(230, 'failed', null, { broadcast: true });
    await add(231, 'failed', null);

    // 取り消した変換：DRが残っているもの、上書きされたもの（出さない）
    const cancelledId = await add(250, 'cancelled', null, {
      broadcast: true,
      name: '取り消した番組',
    });
    await add(251, 'cancelled', null, { name: 'DRのない取り消し' });

    const status = await loadConvertStatus(db, NOON_JST);

    expect(status.active.map((a) => [a.programName, a.stage, a.percent, a.etaSec])).toEqual([
      ['変換中の番組', 'encoding', 41.5, 540],
      ['番組201', 'extracting', null, null],
      ['番組202', 'verifying', null, null],
      ['番組203', 'encoding', null, null],
      ['切り出し中の番組', 'extracting', 37.5, 80],
      ['元の映像を確認中の番組', 'extracting', 100, null],
    ]);
    // 変換マシンが1台なら、マシンの名前は出さない
    expect(status.active.every((a) => a.machine === null)).toBe(true);

    expect(status.queuedCount).toBe(7);
    // 急ぎ：優先度1以下（残した番組、上書きまで6時間未満）
    expect(status.queuedUrgentCount).toBe(2);
    expect(status.queuedTop.map((q) => [q.programName, q.urgent])).toEqual([
      ['残した番組', true],
      ['上書き間近', true],
      ['半日以内に上書き', false],
      ['6番目', false],
      ['やや新しい番組', false],
    ]);

    expect(status.recent.map((r) => [r.programName, r.totalSeconds])).toEqual([
      ['十分前に完了', 3_900],
      ['一時間前に完了', 200],
    ]);
    expect(status.failedCount).toBe(1);

    // 取り消した変換：DRが残っているもののみ「取り消した変換」に出す。変換待ち・失敗の数には入れない
    expect(status.cancelled.map((c) => c.programName)).toEqual(['取り消した番組']);
    expect(status.cancelled.map((c) => c.mediaId)).toEqual([cancelledId]);

    expect(status.machines).toEqual([
      {
        label: 'このマシン（録画サーバー）',
        available: true,
        concurrency: 2,
        windowStart: 1,
        windowEnd: 7,
      },
    ]);
    // 12時は1:00〜7:00の以外なので、変換待ちは待機している
    expect(
      waitingReason({
        queuedCount: status.queuedCount,
        activeCount: status.active.length,
        machines: status.machines,
        hour: status.hour,
      }),
    ).toMatchObject({ kind: 'outside-window', nextStartHour: 1 });
  });

  it('取り消しの確認に添える、同じ記録のDRが上書きされる見込みの時刻（なければnull）', async () => {
    await add(260, 'queued', { priority: 5 }, { broadcast: true, name: 'DRのある待ち' });
    await add(261, 'queued', { priority: 6 }, { name: 'DRのない待ち' });
    const status = await loadConvertStatus(db, NOON_JST);
    const withDr = status.queuedTop.find((q) => q.programName === 'DRのある待ち');
    const withoutDr = status.queuedTop.find((q) => q.programName === 'DRのない待ち');
    expect(withDr?.overwriteAt).toEqual(new Date(start + 86_400_000));
    expect(withDr?.kept).toBe(false);
    expect(withoutDr?.overwriteAt).toBeNull();
  });

  it('変換マシンが2台以上なら、変換中の番組に担当のマシンの呼び名を付ける', async () => {
    const [second] = await db
      .insert(workers)
      .values({
        name: 'extra-1',
        roles: ['encoder'],
        flavor: 'nvidia',
        lastHeartbeatAt: NOON_JST,
        status: 'online',
      })
      .returning({ id: workers.id });
    if (second === undefined) throw new Error('workerを作れなかった');
    await add(
      240,
      'encoding',
      { state: 'active', workerId: second.id, metrics: { progress: { percent: 5, etaSec: 100 } } },
      { name: '追加のマシンの番組' },
    );

    const status = await loadConvertStatus(db, NOON_JST);
    const item = status.active.find((a) => a.programName === '追加のマシンの番組');
    // 一覧の並び（workersのid順）の2番目なので「変換マシン2」。内部の名前（extra-1）は出さない
    expect(item?.machine).toBe('変換マシン2');
    expect(status.active.find((a) => a.programName === '変換中の番組')?.machine).toBe(
      'このマシン（録画サーバー）',
    );
    expect(JSON.stringify(status)).not.toContain('extra-1');
  });

  it('JSONで運んだ状況を、時刻もDateに戻して同じにできる（画面の取り直し）', async () => {
    const status = await loadConvertStatus(db, NOON_JST);
    expect(status.active.length + status.queuedTop.length + status.recent.length).toBeGreaterThan(
      0,
    );
    expect(reviveConvertStatus(toWire(status))).toEqual(status);
  });
});
