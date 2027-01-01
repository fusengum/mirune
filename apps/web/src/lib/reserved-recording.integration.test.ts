import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
import { type TestService, startTestPostgres, withRecording } from '@mirune/shared/testing';
import { listConvertFailures, retryConvert } from './convert-failures';
import { loadConvertStatus } from './convert-status';
import { getWatchTarget } from './programs';

/* 予約で録った番組：DR（放送画質）と変換済みは、記録の番号がなくても同じ録画として扱う（本物のPostgres） */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let channelId: number;
let storageId: number;
const start = Date.parse('2026-11-02T12:00:00Z');
const NOON_JST = new Date('2026-11-02T03:00:00Z');
const RECORDER = 'ch_3273601072';

async function addProgram(id: number): Promise<void> {
  await db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id,
      mirakcProgramId: id,
      channelId,
      eventId: id % 65536,
      startAt: new Date(start + id * 1000),
      endAt: new Date(start + id * 1000 + 10 * 60_000),
      durationMs: 10 * 60_000,
      name: `予約の番組${id}`,
    });
}

/** 予約で録ったDRと変換済み（記録の番号なし、reservation_idのみ） */
async function addReserved(
  id: number,
  converted: 'ready' | 'failed' | 'queued',
  broadcastStatus: 'recorded' | 'expired' = 'recorded',
): Promise<{ broadcastId: number; convertedId: number }> {
  await addProgram(id);
  const common = {
    programId: id,
    origin: 'reservation' as const,
    reservationId: id,
    storageId,
    recordedFrom: new Date(start + id * 1000),
  };
  const [dr] = await db
    .insert(programMedia)
    .values(
      await withRecording(db, {
        ...common,
        kind: 'broadcast',
        status: broadcastStatus,
        path: `/srv/mirune/archive/reserve/${id}.ts`,
        sizeBytes: 1000,
        durationMs: 10 * 60_000,
        estimatedOverwriteAt: new Date(start + 86_400_000),
      }),
    )
    .returning({ id: programMedia.id });
  const [cv] = await db
    .insert(programMedia)
    .values(
      await withRecording(db, {
        ...common,
        kind: 'converted',
        status: converted,
        quality: 'standard',
        path: converted === 'ready' ? `/srv/mirune/archive/converted/${id}.mp4` : null,
        durationMs: 10 * 60_000,
      }),
    )
    .returning({ id: programMedia.id });
  if (dr === undefined || cv === undefined) throw new Error('行を作れなかった');
  // 同じ予約の行を同じ録画に結ぶ（録画の番号は、書く側が付ける）
  return { broadcastId: dr.id, convertedId: cv.id };
}

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  await seed(db);
  const [storage] = await db
    .insert(storages)
    .values({ name: 'rr', kind: 'archive', path: '/srv/mirune/archive' })
    .returning({ id: storages.id });
  const [channel] = await db
    .insert(channels)
    .values({
      networkId: 32736,
      serviceId: 1072,
      mirakcServiceId: 3273601072,
      name: '予約の局',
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

describe('再生画面', () => {
  it('予約で録ったDRと変換済みは1本の録画。ほかの録画は1つで、どちらを開いてももう一方に切り替えられる', async () => {
    const { broadcastId, convertedId } = await addReserved(300, 'ready');
    const fromConverted = await getWatchTarget(db, convertedId);
    expect(fromConverted?.downloadParts.map((s) => s.converted)).toEqual([convertedId]);
    expect(fromConverted?.broadcast?.mediaId).toBe(broadcastId);
    expect(fromConverted?.converted?.mediaId).toBe(convertedId);
    const fromBroadcast = await getWatchTarget(db, broadcastId);
    expect(fromBroadcast?.downloadParts).toHaveLength(1);
    expect(fromBroadcast?.converted?.mediaId).toBe(convertedId);
    expect(fromBroadcast?.broadcast?.mediaId).toBe(broadcastId);
  });

  it('全録の途中で切れた録画（記録の番号が2つ）は別の録画', async () => {
    await addProgram(310);
    const ids: number[] = [];
    for (const [i, recordId] of [3100, 3200].entries()) {
      const record = {
        programId: 310,
        mirakcRecorder: RECORDER,
        mirakcRecordId: recordId,
        recordedFrom: new Date(start + 310_000 + i * 300_000),
        durationMs: 5 * 60_000,
      };
      const [dr] = await db
        .insert(programMedia)
        .values(await withRecording(db, { ...record, kind: 'broadcast', status: 'available' }))
        .returning({ id: programMedia.id });
      const [cv] = await db
        .insert(programMedia)
        .values(
          await withRecording(db, {
            ...record,
            kind: 'converted',
            status: 'ready',
            quality: 'standard',
            path: `/srv/mirune/archive/converted/310-${recordId}.mp4`,
          }),
        )
        .returning({ id: programMedia.id });
      if (dr === undefined || cv === undefined) throw new Error('行を作れなかった');
      ids.push(dr.id, cv.id);
    }
    const target = await getWatchTarget(db, ids[1] ?? 0);
    expect(target?.downloadParts.map((s) => s.converted)).toEqual([ids[1], ids[3]]);
    expect(target?.broadcast?.mediaId).toBe(ids[0]);
  });
});

describe('処理の状況と変換の失敗', () => {
  it('取り消しの確認に添えるDRの上書き見込みが、予約の録画でも付く', async () => {
    const { convertedId } = await addReserved(320, 'queued');
    const status = await loadConvertStatus(db, NOON_JST);
    const queued = status.queuedTop.find((q) => q.mediaId === convertedId);
    expect(queued?.overwriteAt).toEqual(new Date(start + 86_400_000));
  });

  it('変換の失敗は、予約で録ったDRが残っていれば数えてやり直せる。DRが消えていれば数えない', async () => {
    const kept = await addReserved(330, 'failed');
    const gone = await addReserved(331, 'failed', 'expired');
    const list = await listConvertFailures(db);
    expect(list.some((f) => f.mediaId === kept.convertedId)).toBe(true);
    expect(list.some((f) => f.mediaId === gone.convertedId)).toBe(false);
    expect(await retryConvert(db, kept.convertedId)).toEqual({
      status: 'requeued',
      programId: 330,
    });
    expect(await retryConvert(db, gone.convertedId)).toEqual({ status: 'gone' });
  });
});
