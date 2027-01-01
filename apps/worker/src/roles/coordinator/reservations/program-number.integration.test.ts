import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { channels, programs, recordings, reservations, storages } from '@mirune/shared/db';
import { reserveContentPath, reserveRelPath } from '@mirune/shared/domain';
import { createMirakcClient } from '@mirune/shared/mirakc';
import { MockMirakc } from '../../../testing/mock-mirakc';
import { type World, startWorld } from '../../../testing/world';
import { syncReservations } from './sync';

/*
 * 予約の同期は、mirakc Bと放送の番号（mirakc_program_id）で話す（docs/design/program-identity.md §5）。
 * 予約の行が指す番組の番号（Miruneが振る連番）をBに渡さない。
 */

let world: World;
const mock = new MockMirakc();
let url: string;
let tbsId: number;

const TBS = { networkId: 32739, serviceId: 1048, mirakcServiceId: 32739 * 100000 + 1048 };
const BROADCAST_ID = TBS.networkId * 1e10 + TBS.serviceId * 1e5 + 77;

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
  await world.db.delete(channels).where(eq(channels.networkId, TBS.networkId));
  const [tbs] = await world.db
    .insert(channels)
    .values({
      ...TBS,
      name: 'ＴＢＳ',
      type: 'GR',
      channel: '22',
      transportGroup: 'GR22',
      timeshiftEnabled: false,
    })
    .returning();
  if (tbs === undefined) throw new Error('準備に失敗した');
  tbsId = tbs.id;
});

const deps = () => world.deps({ clientB: createMirakcClient({ baseUrl: url, timeoutMs: 5_000 }) });

describe('予約の同期と放送の番号', () => {
  it('Bには放送の番号を渡し、登録・録画中・完了・取り込みまで通る（番組の番号は連番のまま）', async () => {
    const start = new Date(Date.now() - 40 * 60_000);
    const durationMs = 30 * 60_000;
    const [program] = await world.db
      .insert(programs)
      .overridingSystemValue()
      .values({
        mirakcProgramId: BROADCAST_ID,
        channelId: tbsId,
        eventId: 77,
        startAt: start,
        endAt: new Date(start.getTime() + durationMs),
        durationMs,
        name: '番組77',
      })
      .returning();
    if (program === undefined) throw new Error('準備に失敗した');
    // 番組の番号は連番で、放送の番号とは違う
    expect(program.id).toBeLessThan(10 ** 10);
    mock.programs.set(TBS.mirakcServiceId, [
      {
        id: BROADCAST_ID,
        eventId: 77,
        serviceId: TBS.serviceId,
        networkId: TBS.networkId,
        startAt: start.getTime(),
        duration: durationMs,
        name: '番組77',
      },
    ]);
    const [storage] = await world.db
      .select()
      .from(storages)
      .where(eq(storages.id, world.archiveId));
    if (storage === undefined) throw new Error('保存先がない');
    const contentPath = reserveContentPath(
      world.archiveRoot,
      storage.path,
      reserveRelPath('TBS', start, program.id),
    );
    const [reservation] = await world.db
      .insert(reservations)
      .values({
        programId: program.id,
        channelId: tbsId,
        mode: 'tuner',
        backend: 'mirakc',
        status: 'pending',
        startAt: program.startAt,
        endAt: program.endAt,
        storageId: world.archiveId,
        contentPath,
      })
      .returning();
    if (reservation === undefined || contentPath === null) throw new Error('準備に失敗した');
    const d = deps();

    // 登録：Bの鍵は放送の番号。externalIdも放送の番号
    await syncReservations(d);
    expect(mock.recordingSchedules.get(BROADCAST_ID)?.tags).toContain(`mirune:${reservation.id}`);
    expect(mock.recordingSchedules.has(program.id)).toBe(false);
    const registered = (
      await world.db.select().from(reservations).where(eq(reservations.id, reservation.id))
    )[0];
    expect(registered).toMatchObject({ status: 'scheduled', externalId: String(BROADCAST_ID) });
    // 何度呼んでも二重に登録しない
    await syncReservations(d);
    expect(mock.recordingRequests.filter((r) => r.startsWith('POST'))).toHaveLength(1);

    // 録画中：recorderの鍵も放送の番号
    mock.startRecording(BROADCAST_ID, start.getTime() - 15_000);
    await syncReservations(d);
    expect(
      (await world.db.select().from(reservations).where(eq(reservations.id, reservation.id)))[0]
        ?.status,
    ).toBe('recording');

    // 完了：ファイルを取り込み、録画は番組の番号（連番）を指す
    const path = join(world.archiveRoot, contentPath);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, Buffer.alloc(188 * 1000, 0x47));
    mock.stopRecording(BROADCAST_ID, { state: 'finished' });
    const summary = await syncReservations(d);
    expect(summary.imported).toBe(1);
    const [recording] = await world.db.select().from(recordings);
    expect(recording).toMatchObject({
      programId: program.id,
      origin: 'reservation',
      reservationId: reservation.id,
    });
  });

  it('予約の取り消しも放送の番号でBから消す', async () => {
    const start = new Date(Date.now() + 3_600_000);
    const durationMs = 30 * 60_000;
    const [program] = await world.db
      .insert(programs)
      .overridingSystemValue()
      .values({
        mirakcProgramId: BROADCAST_ID,
        channelId: tbsId,
        eventId: 77,
        startAt: start,
        endAt: new Date(start.getTime() + durationMs),
        durationMs,
        name: '番組77',
      })
      .returning();
    if (program === undefined) throw new Error('準備に失敗した');
    mock.programs.set(TBS.mirakcServiceId, [
      {
        id: BROADCAST_ID,
        eventId: 77,
        serviceId: TBS.serviceId,
        networkId: TBS.networkId,
        startAt: start.getTime(),
        duration: durationMs,
        name: '番組77',
      },
    ]);
    const [storage] = await world.db
      .select()
      .from(storages)
      .where(eq(storages.id, world.archiveId));
    if (storage === undefined) throw new Error('保存先がない');
    const [reservation] = await world.db
      .insert(reservations)
      .values({
        programId: program.id,
        channelId: tbsId,
        mode: 'tuner',
        backend: 'mirakc',
        status: 'pending',
        startAt: program.startAt,
        endAt: program.endAt,
        storageId: world.archiveId,
        contentPath: reserveContentPath(
          world.archiveRoot,
          storage.path,
          reserveRelPath('TBS', start, program.id),
        ),
      })
      .returning();
    if (reservation === undefined) throw new Error('準備に失敗した');
    const d = deps();
    await syncReservations(d);
    expect(mock.recordingSchedules.has(BROADCAST_ID)).toBe(true);
    await world.db
      .update(reservations)
      .set({ status: 'cancelled' })
      .where(eq(reservations.id, reservation.id));
    await syncReservations(d);
    expect(mock.recordingSchedules.has(BROADCAST_ID)).toBe(false);
    expect(
      (await world.db.select().from(reservations).where(eq(reservations.id, reservation.id)))[0]
        ?.externalId,
    ).toBeNull();
  });
});
