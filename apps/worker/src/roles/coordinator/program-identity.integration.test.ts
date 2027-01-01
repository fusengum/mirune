import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { programMedia, programs, recordings } from '@mirune/shared/db';
import {
  type MirakcProgram,
  type MirakcTimeshiftRecord,
  createMirakcClient,
} from '@mirune/shared/mirakc';
import { MockMirakc } from '../../testing/mock-mirakc';
import { type World, startWorld } from '../../testing/world';
import { reconcileAll } from './reconcile';

/*
 * 番組の番号と録画1回分の表（docs/design/program-identity.md）：書く側が新しい列も埋める。
 * 突き合わせは、番組の行に放送の番号を、記録ごとに録画の行を作って、実体（DRと変換済み）を結ぶ。
 */

const NID = 32738;
const SID = 1040;
const MIRAKC_SERVICE_ID = NID * 100000 + SID;
const RECORDER = `ch_${MIRAKC_SERVICE_ID}`;
const EVENT_ID = 888;
const PROGRAM_ID = NID * 10 ** 10 + SID * 10 ** 5 + EVENT_ID;
const START = Date.UTC(2026, 10, 6, 10, 0);
const RECORD_ID = Math.floor(START / 1000);

let world: World;
const mock = new MockMirakc();
let url: string;

const program: MirakcProgram = {
  id: PROGRAM_ID,
  eventId: EVENT_ID,
  serviceId: SID,
  networkId: NID,
  startAt: START,
  duration: 3_600_000,
  name: '記録の番組',
};

const record: MirakcTimeshiftRecord = {
  id: RECORD_ID,
  program,
  startTime: START + 1_000,
  duration: 3_599_000,
  size: 1_000_000,
  recording: false,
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

const reconcile = () => {
  mock.addRecorder({
    name: RECORDER,
    serviceId: SID,
    networkId: NID,
    mirakcServiceId: MIRAKC_SERVICE_ID,
    records: [record],
  });
  return reconcileAll(world.deps({ client: createMirakcClient({ baseUrl: url }) }));
};

describe('突き合わせが書く放送の番号と録画', () => {
  it('番組の行に放送の番号を、記録に録画の行を作り、実体（DRと変換済み）が同じ録画を指す', async () => {
    await reconcile();
    const [row] = await world.db
      .select()
      .from(programs)
      .where(eq(programs.mirakcProgramId, PROGRAM_ID));
    expect(row?.mirakcProgramId).toBe(PROGRAM_ID);
    // 番組の番号はMiruneが振る連番
    expect(row?.id).toBeLessThan(10 ** 10);

    const list = await world.db.select().from(recordings);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      programId: row?.id,
      origin: 'timeshift',
      mirakcRecorder: RECORDER,
      mirakcRecordId: RECORD_ID,
      recordedFrom: new Date(START + 1_000),
      reservationId: null,
    });
    const media = await world.db
      .select()
      .from(programMedia)
      .where(eq(programMedia.programId, row?.id ?? 0));
    const kinds = media.map((m) => m.kind).sort();
    // 変換の行まで作られていれば（既定の局の設定）、DRと同じ録画を指す
    expect(kinds).toContain('broadcast');
    for (const m of media) expect(m.recordingId).toBe(list[0]?.id);

    // もう一度突き合わせても、録画は増えず、録画の頭も動かない
    await reconcile();
    expect(await world.db.select().from(recordings)).toHaveLength(1);
  });
});
