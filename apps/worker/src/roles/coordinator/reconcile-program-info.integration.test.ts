import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { channels, programs } from '@mirune/shared/db';
import {
  type MirakcProgram,
  type MirakcTimeshiftRecord,
  createMirakcClient,
} from '@mirune/shared/mirakc';
import { MockMirakc } from '../../testing/mock-mirakc';
import { type World, startWorld } from '../../testing/world';
import { reconcileAll } from './reconcile';

/*
 * 録画の突き合わせが作る番組の行にも、記録に残る放送時点の番組情報を入れる。
 * 番組情報の取り込みが先に入れた値は、上書きしない（空の項目だけを埋める）。
 */

const NID = 32738;
const SID = 1040;
const MIRAKC_SERVICE_ID = NID * 100000 + SID;
const RECORDER = `ch_${MIRAKC_SERVICE_ID}`;
const EVENT_ID = 777;
const PROGRAM_ID = NID * 10 ** 10 + SID * 10 ** 5 + EVENT_ID;
const START = Date.UTC(2026, 10, 6, 10, 0);

let world: World;
const mock = new MockMirakc();
let url: string;
let channelId: number;

const programWith = (over: Partial<MirakcProgram> = {}): MirakcProgram => ({
  id: PROGRAM_ID,
  eventId: EVENT_ID,
  serviceId: SID,
  networkId: NID,
  startAt: START,
  duration: 3_600_000,
  name: '記録の番組',
  description: '記録の説明',
  extended: { 出演者: '記録の出演者', 制作: '記録の制作' },
  video: { type: 'mpeg2', resolution: '1080i', streamContent: 1, componentType: 0xb3 },
  genres: [{ lv1: 1, lv2: 1 }],
  audios: [{ componentType: 3, isMain: true, samplingRate: 48000, langs: ['jpn'] }],
  ...over,
});

const record = (program: MirakcProgram): MirakcTimeshiftRecord => ({
  id: Math.floor(START / 1000),
  program,
  startTime: START + 1_000,
  duration: 3_599_000,
  size: 1_000_000,
  recording: false,
});

beforeAll(async () => {
  world = await startWorld();
  url = await mock.start();
  // startWorldが日テレ１（全録）を登録している
  const [row] = await world.db
    .select({ id: channels.id })
    .from(channels)
    .where(eq(channels.mirakcServiceId, MIRAKC_SERVICE_ID));
  if (row === undefined) throw new Error('準備に失敗した');
  channelId = row.id;
}, 240_000);

afterAll(async () => {
  await mock.stop();
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  mock.reset();
});

const reconcile = (program: MirakcProgram) => {
  mock.addRecorder({
    name: RECORDER,
    serviceId: SID,
    networkId: NID,
    mirakcServiceId: MIRAKC_SERVICE_ID,
    records: [record(program)],
  });
  return reconcileAll(world.deps({ client: createMirakcClient({ baseUrl: url }) }));
};

const rowOf = async () =>
  (await world.db.select().from(programs).where(eq(programs.mirakcProgramId, PROGRAM_ID)))[0];

describe('録画の突き合わせと番組情報', () => {
  it('番組の行を作るとき、記録の番組情報（拡張・映像・音声・ジャンル）も入れる', async () => {
    await reconcile(programWith());
    const row = await rowOf();
    expect(row?.description).toBe('記録の説明');
    expect(row?.extended).toEqual([
      { heading: '出演者', body: '記録の出演者' },
      { heading: '制作', body: '記録の制作' },
    ]);
    expect(row?.video).toMatchObject({ resolution: '1080i', componentType: 0xb3 });
    expect(row?.genres).toEqual([{ lv1: 1, lv2: 1 }]);
    expect(row?.audios).toHaveLength(1);
  });

  it('すでにある行は、空の項目だけを埋める。取り込み済みの値は上書きしない', async () => {
    await world.db
      .insert(programs)
      .overridingSystemValue()
      .values({
        id: PROGRAM_ID,
        mirakcProgramId: PROGRAM_ID,
        channelId,
        eventId: EVENT_ID,
        startAt: new Date(START),
        endAt: new Date(START + 3_600_000),
        durationMs: 3_600_000,
        name: '取り込み済みの番組',
        description: '取り込み済みの説明',
        genres: [{ lv1: 7, lv2: 0 }],
      });
    await reconcile(programWith());
    const row = await rowOf();
    expect(row?.name).toBe('取り込み済みの番組');
    expect(row?.description).toBe('取り込み済みの説明');
    expect(row?.genres).toEqual([{ lv1: 7, lv2: 0 }]);
    // 空だった項目は埋まる
    expect(row?.extended).toHaveLength(2);
    expect(row?.video).not.toBeNull();
    expect(row?.audios).toHaveLength(1);
  });
});
