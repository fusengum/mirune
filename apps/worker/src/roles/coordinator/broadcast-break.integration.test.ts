import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { channels, notifications, programs, recordersInBroadcastBreak } from '@mirune/shared/db';
import { BREAK_GRACE_MS } from '@mirune/shared/domain';
import { createMirakcClient } from '@mirune/shared/mirakc';
import { redisKeys } from '@mirune/shared/queue';
import { MockMirakc } from '../../testing/mock-mirakc';
import { type World, startWorld } from '../../testing/world';
import { runHealth } from './health';
import { recordRecorderStop } from './tuner-faults';

/*
 * 放送休止（その局の番組情報に番組がない時間帯）の扱い（docs/design/broadcast-break.md）。
 * 本物のPostgres・Redisとモックのmirakc。時計は差し替える。
 * 例はBS11の深夜：04:00〜04:01「エンディング」のあと、04:59の「オープニング」まで番組がない。
 */

const MIN = 60_000;
const RECORDER = 'ch_3273801040';

let world: World;
let mirakc: MockMirakc;
let mirakcUrl: string;
let stateDir: string;
let clock: number;
let sequence = 0;

const at = (hhmm: string) => Date.parse(`2026-11-09T${hhmm}:00+09:00`);

beforeAll(async () => {
  world = await startWorld();
  mirakc = new MockMirakc();
  mirakcUrl = await mirakc.start();
}, 240_000);

afterAll(async () => {
  await mirakc.stop();
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  mirakc.reset();
  mirakc.addRecorder({
    name: RECORDER,
    serviceId: 1040,
    networkId: 32738,
    mirakcServiceId: 3273801040,
    recording: true,
  });
  stateDir = await mkdtemp(join(tmpdir(), 'mirune-break-state-'));
  clock = at('03:50');
  sequence = 0;
});

afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

const deps = () =>
  world.deps({
    client: createMirakcClient({ baseUrl: mirakcUrl, timeoutMs: 3_000 }),
    mirakcABaseUrl: mirakcUrl,
    now: () => new Date(clock),
    mirakcStateDir: stateDir,
  });
const advanceTo = (hhmm: string) => {
  clock = at(hhmm);
};
const advance = (minutes: number) => {
  clock += minutes * MIN;
};

async function addProgram(start: string, end: string): Promise<void> {
  sequence += 1;
  await world.db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id: 327380104010000 + sequence,
      mirakcProgramId: 327380104010000 + sequence,
      channelId: world.channelId,
      eventId: sequence,
      startAt: new Date(at(start)),
      endAt: new Date(at(end)),
      durationMs: at(end) - at(start),
      name: `番組${sequence}`,
    });
}

/** BS11の深夜の番組情報：エンディングのあと、オープニングまで番組がない */
async function addMaintenanceNight(): Promise<void> {
  await addProgram('03:00', '04:00');
  await addProgram('04:00', '04:01');
  await addProgram('04:59', '05:00');
  await addProgram('05:00', '06:00');
}

const rows = () => world.db.select().from(notifications).orderBy(notifications.id);
const kinds = async () => (await rows()).map((row) => row.kind);

describe('recordersInBroadcastBreak', () => {
  it('番組の隙間の中の局を返す', async () => {
    await addMaintenanceNight();
    const found = await recordersInBroadcastBreak(world.db, [RECORDER], new Date(at('04:30')));
    expect([...found]).toEqual([RECORDER]);
  });

  it('放送中、番組情報がない局、局が見つからないrecorderは含めない', async () => {
    await addMaintenanceNight();
    expect(
      (await recordersInBroadcastBreak(world.db, [RECORDER], new Date(at('03:30')))).size,
    ).toBe(0);
    // 休止が明けた後（猶予の外）
    expect(
      (
        await recordersInBroadcastBreak(
          world.db,
          [RECORDER],
          new Date(at('04:59') + BREAK_GRACE_MS + 1),
        )
      ).size,
    ).toBe(0);
    expect((await recordersInBroadcastBreak(world.db, ['ch_1'], new Date(at('04:30')))).size).toBe(
      0,
    );
    expect((await recordersInBroadcastBreak(world.db, ['x'], new Date(at('04:30')))).size).toBe(0);
  });

  it('番組情報が空の局は休止と見なさない', async () => {
    expect(
      (await recordersInBroadcastBreak(world.db, [RECORDER], new Date(at('04:30')))).size,
    ).toBe(0);
  });

  it('休止が明けた直後は、猶予のあいだだけ休止のつづきとして扱う', async () => {
    await addMaintenanceNight();
    const justAfter = new Date(at('04:59') + 30_000);
    expect((await recordersInBroadcastBreak(world.db, [RECORDER], justAfter)).size).toBe(1);
  });
});

describe('チューナーの異常（止まる・始まるの繰り返し）', () => {
  const stopThreeTimes = async (): Promise<boolean[]> => {
    const results: boolean[] = [];
    for (let i = 0; i < 3; i += 1) {
      results.push(await recordRecorderStop(deps(), RECORDER));
      advance(1);
    }
    return results;
  };

  it('放送休止のあいだに繰り返し止まっても、異常にしない', async () => {
    await addMaintenanceNight();
    advanceTo('04:10');
    expect(await stopThreeTimes()).toEqual([false, false, false]);
    await recordRecorderStop(deps(), RECORDER);
    expect(await kinds()).toEqual([]);
  });

  it('番組情報がない局は、3回で異常にする', async () => {
    advanceTo('04:10');
    expect(await stopThreeTimes()).toEqual([false, false, true]);
    expect(await kinds()).toEqual(['tuner_fault']);
  });

  it('休止のあいだに数えた分は捨てる。休止が明けてからまだ止まっていれば、そこから数え直す', async () => {
    await addMaintenanceNight();
    // 休止の前に2回止まった（03:58、03:59）
    advanceTo('03:58');
    await recordRecorderStop(deps(), RECORDER);
    advance(1);
    await recordRecorderStop(deps(), RECORDER);
    // 休止中の1回で、それまでの分も数えない
    advanceTo('04:30');
    expect(await recordRecorderStop(deps(), RECORDER)).toBe(false);
    expect(await world.redis.exists(redisKeys.recorderStops(RECORDER))).toBe(0);

    // 休止が明けた（04:59）直後の猶予のあいだの止まりも数えない
    clock = at('04:59') + 30_000;
    expect(await recordRecorderStop(deps(), RECORDER)).toBe(false);
    // 猶予が過ぎてから3回止まれば、異常
    clock = at('04:59') + BREAK_GRACE_MS + MIN;
    expect(await stopThreeTimes()).toEqual([false, false, true]);
    expect(await kinds()).toEqual(['tuner_fault']);
  });
});

describe('全録の停止の確認（health）', () => {
  const check = () => runHealth(deps());
  const stopRecording = () => {
    mirakc.recorders.get(RECORDER)!.recording = false;
  };

  it('放送休止のあいだは、止まっていても通知しない。状態も持たない', async () => {
    await addMaintenanceNight();
    stopRecording();
    advanceTo('04:10');
    for (let i = 0; i < 20; i += 1) {
      const summary = await check();
      expect(summary.down).toBe(false);
      expect(summary.downNotified).toBe(false);
      advance(1);
    }
    expect(await rows()).toHaveLength(0);
    expect(await world.redis.exists(redisKeys.healthRecording)).toBe(0);
  });

  it('休止が明けてもまだ止まっていれば、そこから数え直して通知する', async () => {
    await addMaintenanceNight();
    stopRecording();
    advanceTo('04:50');
    await check();
    // 休止の終わり（04:59）と猶予（1分半）を過ぎるまでは、数え始めない
    clock = at('04:59') + BREAK_GRACE_MS + 1000;
    expect((await check()).down).toBe(true);
    expect(await rows()).toHaveLength(0);
    const countedFrom = clock;
    // 3分たったら通知（数え始めはここ）
    advance(2);
    expect((await check()).downNotified).toBe(false);
    advance(1);
    expect((await check()).downNotified).toBe(true);
    const [row] = await rows();
    expect(row).toMatchObject({ kind: 'recording_down' });
    expect(row?.payload).toMatchObject({ downSince: countedFrom });
  });

  it('休止が明けたころに録画が戻れば、何も通知しない', async () => {
    await addMaintenanceNight();
    stopRecording();
    advanceTo('04:50');
    await check();
    clock = at('04:59') + 20_000;
    await check();
    mirakc.recorders.get(RECORDER)!.recording = true;
    advance(2);
    await check();
    expect(await rows()).toHaveLength(0);
  });

  it('休止の前から止まっていて通知済みなら、休止に入っても「戻った」とは知らせない', async () => {
    await addMaintenanceNight();
    stopRecording();
    advanceTo('03:50');
    await check();
    advance(3);
    expect((await check()).downNotified).toBe(true);
    expect(await kinds()).toEqual(['recording_down']);

    // 04:00を過ぎて休止に入った。録画は止まったまま
    advanceTo('04:20');
    await check();
    expect(await kinds()).toEqual(['recording_down']);
    // 休止が明けても止まっていれば、止まりの通知が続く（戻った通知は出ない）。録画が戻ればそこで出る
    mirakc.recorders.get(RECORDER)!.recording = true;
    clock = at('05:10');
    await check();
    expect(await kinds()).toEqual(['recording_down', 'recording_recovered']);
  });

  it('番組情報がない局は、3分で通知する', async () => {
    stopRecording();
    advanceTo('04:10');
    await check();
    advance(3);
    expect((await check()).downNotified).toBe(true);
  });

  it('休止の局と本物の故障の局が一緒に止まっていても、故障のほうは通知する', async () => {
    await addMaintenanceNight();
    stopRecording();
    // 別の局（番組情報あり、放送中）も止まっている
    const [other] = await world.db
      .insert(channels)
      .values({
        networkId: 32738,
        serviceId: 1041,
        mirakcServiceId: 3273801041,
        name: '日テレ２',
        type: 'GR',
        channel: '25',
        transportGroup: 'GR25',
        timeshiftEnabled: true,
      })
      .returning();
    if (other === undefined) throw new Error('局を作れなかった');
    await world.db
      .insert(programs)
      .overridingSystemValue()
      .values({
        id: 327380104110001,
        mirakcProgramId: 327380104110001,
        channelId: other.id,
        eventId: 1,
        startAt: new Date(at('03:00')),
        endAt: new Date(at('06:00')),
        durationMs: 3 * 3_600_000,
        name: '放送中の番組',
      });
    mirakc.addRecorder({
      name: 'ch_3273801041',
      serviceId: 1041,
      networkId: 32738,
      mirakcServiceId: 3273801041,
      recording: false,
    });
    advanceTo('04:10');
    await check();
    advance(3);
    expect((await check()).downNotified).toBe(true);
    const [row] = await rows();
    expect(row?.payload).toMatchObject({ recorders: ['ch_3273801041'] });
    expect(row?.message).toContain('日テレ２');
    expect(row?.message).not.toContain('日テレ１');
  });
});
