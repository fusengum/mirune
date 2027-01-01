import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { programs } from '@mirune/shared/db';
import {
  type MirakcProgram,
  type MirakcTimeshiftRecord,
  createMirakcClient,
} from '@mirune/shared/mirakc';
import { MockMirakc } from '../../testing/mock-mirakc';
import { type World, startWorld } from '../../testing/world';
import { importEpg } from './epg-import';
import { reconcileAll } from './reconcile';

/*
 * 延長した番組（録画が予定の終わりを超えて続いた）の終わりを、録画の実際の終わりに合わせる
 * （docs/design/retention.md §10）。番組情報の取り込みが、予定の終わりに戻さない。
 */

const NID = 32738;
const SID = 1040;
const MIRAKC_SERVICE_ID = NID * 100000 + SID;
const RECORDER = `ch_${MIRAKC_SERVICE_ID}`;
const EVENT_ID = 888;
const PROGRAM_ID = NID * 10 ** 10 + SID * 10 ** 5 + EVENT_ID;
const MIN = 60_000;
const START = Date.UTC(2026, 11, 5, 9, 30);

let world: World;
const mock = new MockMirakc();
let url: string;

const planned: MirakcProgram = {
  id: PROGRAM_ID,
  eventId: EVENT_ID,
  serviceId: SID,
  networkId: NID,
  startAt: START,
  duration: 205 * MIN,
  name: '延長した番組',
};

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
});

const reconcile = (durationMs: number, recording = false) => {
  const record: MirakcTimeshiftRecord = {
    id: Math.floor(START / 1000),
    program: planned,
    startTime: START,
    duration: durationMs,
    size: 1_000_000,
    recording,
  };
  mock.addRecorder({
    name: RECORDER,
    serviceId: SID,
    networkId: NID,
    mirakcServiceId: MIRAKC_SERVICE_ID,
    records: [record],
  });
  return reconcileAll(world.deps({ client: createMirakcClient({ baseUrl: url }) }));
};

const rowOf = async () =>
  (await world.db.select().from(programs).where(eq(programs.mirakcProgramId, PROGRAM_ID)))[0];

describe('延長した番組の終わり', () => {
  it('録画が予定の終わりを超えたら、番組の終わりと長さを録画の終わりに合わせる', async () => {
    await reconcile(224 * MIN);
    const row = await rowOf();
    expect(row?.endAt.getTime()).toBe(START + 224 * MIN);
    expect(row?.durationMs).toBe(224 * MIN);
  });

  it('すでにある行（予定の終わり）も延ばす。2回目の突き合わせでも変わらない', async () => {
    await reconcile(205 * MIN);
    expect((await rowOf())?.endAt.getTime()).toBe(START + 205 * MIN);
    await reconcile(224 * MIN);
    await reconcile(224 * MIN);
    expect((await rowOf())?.endAt.getTime()).toBe(START + 224 * MIN);
  });

  it('記録の終わりの数秒のずれでは書き換えない', async () => {
    await reconcile(205 * MIN + 30_000);
    expect((await rowOf())?.endAt.getTime()).toBe(START + 205 * MIN);
  });

  it('録画中は延ばさない（終わってから）', async () => {
    await reconcile(224 * MIN, true);
    expect((await rowOf())?.endAt.getTime()).toBe(START + 205 * MIN);
  });

  it('番組情報の取り込みが、予定の終わりに戻さない', async () => {
    await reconcile(224 * MIN);
    mock.programs.set(MIRAKC_SERVICE_ID, [planned]);
    mock.services = [{ id: MIRAKC_SERVICE_ID, networkId: NID, serviceId: SID, type: 1 }];
    await importEpg(world.deps({ client: createMirakcClient({ baseUrl: url }) }), null);
    const row = await rowOf();
    expect(row?.endAt.getTime()).toBe(START + 224 * MIN);
    expect(row?.durationMs).toBe(224 * MIN);
  });

  it('録画がない番組は、取り込みの終わりに従う', async () => {
    await reconcile(205 * MIN);
    const longer = { ...planned, duration: 215 * MIN };
    mock.programs.set(MIRAKC_SERVICE_ID, [longer]);
    mock.services = [{ id: MIRAKC_SERVICE_ID, networkId: NID, serviceId: SID, type: 1 }];
    await importEpg(world.deps({ client: createMirakcClient({ baseUrl: url }) }), null);
    expect((await rowOf())?.endAt.getTime()).toBe(START + 215 * MIN);
  });
});
