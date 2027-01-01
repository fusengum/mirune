import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  jobs,
  keeps,
  programMedia,
  programs,
  runMigrations,
  seed,
  writeSetting,
} from '@mirune/shared/db';
import { type TestService, startTestPostgres, withRecording } from '@mirune/shared/testing';
import { loadRecordingStatus } from './status';
import {
  loadChannelStoreCopyCounts,
  loadStoreCopyStatus,
  retryStoreCopy,
} from './store-copy-status';

/* DR（放送画質）のまま残す処理の数え方と再実行（本物のPostgres。docs/design/dr-store.md §16.2・§16.3） */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let channelId: number;
const now = new Date('2026-12-29T03:00:00Z');
const RECORDER = 'ch_3273601088';

type StoreCopy = 'pending' | 'copying' | 'failed' | 'missed' | null;

/** DRのまま残す番組のDRの行を作る */
async function add(
  id: number,
  status: 'available' | 'detached' | 'copied' | 'overwritten',
  storeCopy: StoreCopy,
  over: { reason?: 'dr_store' | 'outside_hours'; kept?: boolean; daysAgo?: number } = {},
): Promise<number> {
  const startAt = new Date(now.getTime() - (over.daysAgo ?? 1) * 86_400_000 + id * 1000);
  await db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id,
      mirakcProgramId: id,
      channelId,
      eventId: id % 65536,
      startAt,
      endAt: new Date(startAt.getTime() + 30 * 60_000),
      durationMs: 30 * 60_000,
      name: `残す処理の番組${id}`,
    });
  const [media] = await db
    .insert(programMedia)
    .values(
      await withRecording(db, {
        programId: id,
        kind: 'broadcast',
        status,
        mirakcRecorder: RECORDER,
        mirakcRecordId: id,
        recordedFrom: startAt,
        convertSkipReason: over.reason ?? 'dr_store',
        storeCopy,
      }),
    )
    .returning({ id: programMedia.id });
  if (media === undefined) throw new Error('DRの行を作れなかった');
  if (over.kept === true) await db.insert(keeps).values({ programId: id });
  return media.id;
}

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  await seed(db);
  const [channel] = await db
    .insert(channels)
    .values({
      networkId: 32736,
      serviceId: 1088,
      mirakcServiceId: 3273601088,
      name: '残す処理の局',
      type: 'GR',
      channel: '27',
      transportGroup: 'GR27',
      timeshiftEnabled: true,
    })
    .returning({ id: channels.id });
  if (channel === undefined) throw new Error('準備に失敗した');
  channelId = channel.id;
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

describe('loadStoreCopyStatus', () => {
  it('処理中・順番待ち・失敗を数え、残した番組・DRのまま残す番組でない行・古い失敗は数えない', async () => {
    const copying = await add(1, 'available', 'copying');
    await add(2, 'available', null);
    await add(3, 'detached', 'pending');
    const failed = await add(4, 'available', 'failed');
    const missed = await add(5, 'overwritten', 'missed');
    await add(6, 'overwritten', 'failed'); // 失敗のあとに上書きされた（再実行できない）
    await add(7, 'copied', null); // コピー済み
    await add(8, 'available', null, { kept: true }); // 残した番組は「残した番組のDR」の区画
    await add(9, 'available', null, { reason: 'outside_hours' });
    await add(10, 'available', 'failed', { daysAgo: 10 }); // 7日より前の失敗は一覧に出さない

    await db.insert(jobs).values({
      kind: 'keep_copy',
      programId: 1,
      mediaId: copying,
      queue: 'keep-copy',
      bullmqJobId: `keep-copy-${copying}`,
      state: 'active',
      metrics: { progress: { percent: 37, etaSec: null } },
    });

    const status = await loadStoreCopyStatus(db, now);
    expect(status.activeCount).toBe(1);
    expect(status.active).toEqual([expect.objectContaining({ mediaId: copying, percent: 37 })]);
    expect(status.pendingCount).toBe(2);
    expect(status.failedCount).toBe(3);
    expect(status.failures.map((f) => [f.programId, f.retryable])).toEqual([
      [6, false],
      [5, false],
      [4, true],
    ]);
    expect(status.failures.find((f) => f.mediaId === failed)?.retryable).toBe(true);
    expect(status.failures.find((f) => f.mediaId === missed)?.retryable).toBe(false);

    // 局ごとの数（全録の状態）：失敗はやり直せるもののみ（7日より前のものも、DRが残っていれば数える）
    expect(await loadChannelStoreCopyCounts(db)).toEqual(
      new Map([[channelId, { copying: 1, pending: 2, failed: 2 }]]),
    );
  });

  it('全録の状態は、DRのまま残す間のみ局ごとの数と方式を返す', async () => {
    await writeSetting(db, 'store.mode', 'convert');
    const convert = await loadRecordingStatus(db, now);
    expect(convert.storeMode).toBe('convert');
    expect(convert.channels.find((c) => c.id === channelId)).toMatchObject({
      storeCopying: 0,
      storePending: 0,
      storeFailed: 0,
    });
    await writeSetting(db, 'store.mode', 'dr');
    const dr = await loadRecordingStatus(db, now);
    expect(dr.storeMode).toBe('dr');
    expect(dr.channels.find((c) => c.id === channelId)).toMatchObject({
      storeCopying: 1,
      storePending: 2,
      storeFailed: 2,
    });
    await writeSetting(db, 'store.mode', 'convert');
  });
});

describe('retryStoreCopy', () => {
  it('失敗でDRが残っていれば順番待ちに戻す。上書き済み・失敗でない行は断る', async () => {
    const failed = await add(20, 'available', 'failed');
    expect(await retryStoreCopy(db, failed)).toEqual({ status: 'requeued', programId: 20 });
    const [row] = await db.select().from(programMedia).where(eq(programMedia.id, failed));
    expect(row?.storeCopy).toBe('pending');
    // 二度目は失敗の状態ではない
    expect(await retryStoreCopy(db, failed)).toEqual({ status: 'not_failed' });

    expect(await retryStoreCopy(db, await add(21, 'overwritten', 'missed'))).toEqual({
      status: 'gone',
    });
    expect(await retryStoreCopy(db, await add(22, 'overwritten', 'failed'))).toEqual({
      status: 'gone',
    });
    expect(
      await retryStoreCopy(db, await add(23, 'available', 'failed', { reason: 'outside_hours' })),
    ).toEqual({ status: 'not_found' });
    expect(await retryStoreCopy(db, 999_999)).toEqual({ status: 'not_found' });
  });
});
