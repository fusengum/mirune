import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { type DatabaseHandle, createDb, programMedia, programs } from '@mirune/shared/db';
import {
  type MirakcProgram,
  type MirakcTimeshiftRecord,
  createMirakcClient,
} from '@mirune/shared/mirakc';
import { redisKeys } from '@mirune/shared/queue';
import { MockMirakc } from '../../testing/mock-mirakc';
import { type World, startWorld } from '../../testing/world';
import { reconcileAll } from './reconcile';

/*
 * 終わった記録の値が前の突き合わせと同じなら、記録ごとの読み書きをしない。
 * 値（大きさ・長さ・終わり・状態・上書きの見込み）や番組の行（空の項目・延長した終わり）が変わる記録は書く。
 */

const NID = 32738;
const SID = 1040;
const MIRAKC_SERVICE_ID = NID * 100000 + SID;
const RECORDER = `ch_${MIRAKC_SERVICE_ID}`;
const EVENT_ID = 999;
const PROGRAM_ID = NID * 10 ** 10 + SID * 10 ** 5 + EVENT_ID;
const MIN = 60_000;
const START = Date.UTC(2026, 11, 6, 9, 0);

let world: World;
let counted: DatabaseHandle;
const mock = new MockMirakc();
let url: string;
/** 放送画質の行の書き込み（insert ... on conflict）と、番組の行のロックの数 */
const issued = { mediaUpserts: 0, programLocks: 0 };

const program: MirakcProgram = {
  id: PROGRAM_ID,
  eventId: EVENT_ID,
  serviceId: SID,
  networkId: NID,
  startAt: START,
  duration: 30 * MIN,
  name: '変わらない番組',
  description: '記録の説明',
};

const recordOf = (over: Partial<MirakcTimeshiftRecord> = {}): MirakcTimeshiftRecord => ({
  id: Math.floor(START / 1000),
  program,
  startTime: START,
  duration: 30 * MIN,
  size: 1_000_000,
  recording: false,
  ...over,
});

beforeAll(async () => {
  world = await startWorld();
  url = await mock.start();
  counted = createDb(world.databaseUrl, {
    max: 2,
    logger: {
      logQuery: (query, params) => {
        if (query.startsWith('insert into "program_media"') && params.includes('broadcast')) {
          issued.mediaUpserts += 1;
        }
        if (query.includes('pg_advisory_xact_lock')) issued.programLocks += 1;
      },
    },
  });
}, 240_000);

afterAll(async () => {
  await counted.close();
  await mock.stop();
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  mock.reset();
});

/** 1回突き合わせて、その間の書き込みの数を返す */
const reconcile = async (record: MirakcTimeshiftRecord) => {
  mock.addRecorder({
    name: RECORDER,
    serviceId: SID,
    networkId: NID,
    mirakcServiceId: MIRAKC_SERVICE_ID,
    records: [record],
  });
  issued.mediaUpserts = 0;
  issued.programLocks = 0;
  await reconcileAll(world.deps({ db: counted.db, client: createMirakcClient({ baseUrl: url }) }));
  return { ...issued };
};

const mediaRow = async () =>
  (await world.db.select().from(programMedia).where(eq(programMedia.kind, 'broadcast')))[0];
const programRow = async () =>
  (await world.db.select().from(programs).where(eq(programs.mirakcProgramId, PROGRAM_ID)))[0];

describe('値の変わらない終わった記録', () => {
  it('2回目の突き合わせでは、番組の行も放送画質の行も書かない', async () => {
    expect(await reconcile(recordOf())).toEqual({ mediaUpserts: 1, programLocks: 1 });
    const before = await mediaRow();
    expect(await reconcile(recordOf())).toEqual({ mediaUpserts: 0, programLocks: 0 });
    expect(await mediaRow()).toEqual(before);
  });

  it('コピー済みの行は、記録が縮んでも書かない（値を保つ）', async () => {
    await reconcile(recordOf());
    await world.db
      .update(programMedia)
      .set({ status: 'copied' })
      .where(eq(programMedia.kind, 'broadcast'));
    expect(await reconcile(recordOf({ size: 500_000 }))).toEqual({
      mediaUpserts: 0,
      programLocks: 0,
    });
    expect((await mediaRow())?.sizeBytes).toBe(1_000_000);
  });
});

describe('値の変わる記録は書く', () => {
  it('録画中の記録は毎回書く', async () => {
    await reconcile(recordOf({ recording: true, duration: 10 * MIN }));
    expect(await reconcile(recordOf({ recording: true, duration: 10 * MIN }))).toEqual({
      mediaUpserts: 1,
      programLocks: 1,
    });
    expect((await mediaRow())?.status).toBe('recording');
  });

  it('録画が終わると、大きさ・長さ・終わり・状態が変わる', async () => {
    await reconcile(recordOf({ recording: true, duration: 10 * MIN, size: 300_000 }));
    expect(await reconcile(recordOf())).toEqual({ mediaUpserts: 1, programLocks: 1 });
    const row = await mediaRow();
    expect(row?.status).toBe('available');
    expect(row?.sizeBytes).toBe(1_000_000);
    expect(row?.durationMs).toBe(30 * MIN);
    expect(row?.recordedTo?.getTime()).toBe(START + 30 * MIN);
  });

  it('リングの頭が削られて縮んだ記録は、大きさと長さを書き直す', async () => {
    await reconcile(recordOf());
    expect(await reconcile(recordOf({ size: 600_000, duration: 20 * MIN }))).toMatchObject({
      mediaUpserts: 1,
    });
    const row = await mediaRow();
    expect(row?.sizeBytes).toBe(600_000);
    expect(row?.durationMs).toBe(20 * MIN);
  });

  it('上書き済みにした行と、削除の印のある行は、記録があればavailableに戻す', async () => {
    await reconcile(recordOf());
    await world.db
      .update(programMedia)
      .set({ status: 'overwritten' })
      .where(eq(programMedia.kind, 'broadcast'));
    await reconcile(recordOf());
    expect((await mediaRow())?.status).toBe('available');

    await world.db
      .update(programMedia)
      .set({ deletedAt: new Date() })
      .where(eq(programMedia.kind, 'broadcast'));
    expect(await reconcile(recordOf())).toMatchObject({ mediaUpserts: 1 });
    expect((await mediaRow())?.deletedAt).toBeNull();
  });

  it('測ったリングの保持の幅が変わると、上書きの見込みを書き直す', async () => {
    await reconcile(recordOf());
    const span = 3 * 86_400_000;
    await world.redis.set(redisKeys.ringSpan(RECORDER), String(span));
    expect(await reconcile(recordOf())).toMatchObject({ mediaUpserts: 1 });
    expect((await mediaRow())?.estimatedOverwriteAt?.getTime()).toBe(START + span);
  });

  it('番組の行の空になった項目は、記録の番組情報で埋め直す', async () => {
    await reconcile(recordOf());
    await world.db
      .update(programs)
      .set({ description: null })
      .where(eq(programs.mirakcProgramId, PROGRAM_ID));
    expect(await reconcile(recordOf())).toMatchObject({ programLocks: 1 });
    expect((await programRow())?.description).toBe('記録の説明');
  });

  it('番組の終わりが予定に戻されたら、延長した記録の終わりまで延ばし直す', async () => {
    await reconcile(recordOf({ duration: 45 * MIN }));
    expect((await programRow())?.endAt.getTime()).toBe(START + 45 * MIN);
    await world.db
      .update(programs)
      .set({ endAt: new Date(START + 30 * MIN), durationMs: 30 * MIN })
      .where(eq(programs.mirakcProgramId, PROGRAM_ID));
    expect(await reconcile(recordOf({ duration: 45 * MIN }))).toMatchObject({ programLocks: 1 });
    const row = await programRow();
    expect(row?.endAt.getTime()).toBe(START + 45 * MIN);
    expect(row?.durationMs).toBe(45 * MIN);
  });

  it('番組の長さが終わりと合わなければ、合わせ直す', async () => {
    await reconcile(recordOf());
    await world.db
      .update(programs)
      .set({ durationMs: 29 * MIN })
      .where(eq(programs.mirakcProgramId, PROGRAM_ID));
    expect(await reconcile(recordOf())).toMatchObject({ programLocks: 1 });
    expect((await programRow())?.durationMs).toBe(30 * MIN);
  });

  it('ミリ秒より細かい時刻の行は、比べずに書く', async () => {
    await reconcile(recordOf());
    await world.db.execute(
      sql`update program_media set recorded_to = recorded_to + interval '1 microsecond' where kind = 'broadcast'`,
    );
    expect(await reconcile(recordOf())).toMatchObject({ mediaUpserts: 1 });
    expect((await mediaRow())?.recordedTo?.getTime()).toBe(START + 30 * MIN);
    expect(await reconcile(recordOf())).toEqual({ mediaUpserts: 0, programLocks: 0 });
  });
});
