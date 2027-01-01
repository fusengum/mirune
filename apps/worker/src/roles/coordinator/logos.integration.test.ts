import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { channels, stationLogos, tunerHosts, tuners } from '@mirune/shared/db';
import { type MirakcTimeshiftRecord, createMirakcClient } from '@mirune/shared/mirakc';
import { redisKeys } from '@mirune/shared/queue';
import { logoLine } from '../../testing/logo-fixture';
import { MockMirakc } from '../../testing/mock-mirakc';
import { type World, startWorld } from '../../testing/world';
import { createCoordinator } from './coordinator';
import type { Deps } from './deps';
import { runLogosJob } from './logos';

/*
 * 局ロゴの収集の結合テスト：本物のPostgres・Redis（testcontainers）と、モックのmirakc A・B。
 * collect-logosは偽の道具（testing/fake-bin/mirakc-arib）。起動してすぐFAKE_LOGO_LINES_FILEのJSONLを出し、
 * 標準入力が終わるまで読み続ける（実物はライブ入力では終わらない）。
 */

const fakeArib = fileURLToPath(new URL('../../testing/fake-bin/mirakc-arib', import.meta.url));

const NTV1 = 3273801040; // 日テレ１（全録。ロゴ17）
const NTV2 = 3273801041; // 日テレ２（全録していない。同じロゴ）
const EX1 = 3274101064; // テレ朝（ロゴ1）
const EX2 = 3274101065; // （ロゴ2）
const EX3 = 3274101066; // （ロゴ3）
const NHK1 = 3273601024; // NHK総合１（ロゴ0）
const TBS = 3273901048; // TBS（ロゴのIDが分からない）
const RECORDER = `ch_${NTV1}`;
const MIN = 60_000;
const jst = (text: string): Date => new Date(`${text}:00+09:00`);

let world: World;
const a = new MockMirakc();
const b = new MockMirakc();
let aUrl: string;
let bUrl: string;
let dir: string;
const originalLogoLines = process.env.FAKE_LOGO_LINES_FILE;

const record = (id: number, durationMs = 30 * MIN): MirakcTimeshiftRecord => ({
  id,
  startTime: id * 1000,
  duration: durationMs,
  size: 2_000_000_000,
  recording: false,
  program: {
    id: 32738 * 10 ** 10 + 1040 * 10 ** 5 + 1,
    eventId: 1,
    serviceId: 1040,
    networkId: 32738,
    startAt: id * 1000,
    duration: durationMs,
    name: '番組',
  },
});

async function fakeLogos(...lines: string[]): Promise<void> {
  const file = join(dir, `lines-${Date.now()}-${Math.random()}.jsonl`);
  await writeFile(file, lines.length === 0 ? '' : `${lines.join('\n')}\n`);
  process.env.FAKE_LOGO_LINES_FILE = file;
}

const deps = (over: Partial<Deps> = {}): Deps =>
  world.deps({
    client: createMirakcClient({ baseUrl: aUrl }),
    clientB: createMirakcClient({ baseUrl: bUrl, timeoutMs: 2_000 }),
    mirakcAribPath: fakeArib,
    now: () => jst('2026-11-07T14:00'),
    ...over,
  });

/** 指定の項目を外したdeps（予約・視聴用がない、mirakc-aribがない、を作る） */
const depsWithout = (key: 'clientB' | 'mirakcAribPath'): Deps =>
  Object.fromEntries(Object.entries(deps()).filter(([name]) => name !== key)) as unknown as Deps;

const rows = () =>
  world.db
    .select()
    .from(stationLogos)
    .orderBy(asc(stationLogos.networkId), asc(stationLogos.logoId), asc(stationLogos.logoType));
const attemptOf = async (group: string) => {
  const raw = await world.redis.hget(redisKeys.logoAttempts, group);
  return raw === null ? null : (JSON.parse(raw) as { at: number; outcome: string });
};

async function until<T>(check: () => Promise<T | false> | T | false, what: string): Promise<T> {
  const limit = Date.now() + 15_000;
  for (;;) {
    const value = await check();
    if (value !== false) return value;
    if (Date.now() > limit) throw new Error(`待っても起きなかった：${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

beforeAll(async () => {
  world = await startWorld();
  aUrl = await a.start();
  bUrl = await b.start();
  dir = await mkdtemp(join(tmpdir(), 'mirune-logos-int-'));
  const { db } = world;
  // 既定の局（日テレ１）にロゴのIDを付け、そのほかの局を足す
  await db.update(channels).set({ logoId: 17 }).where(eq(channels.mirakcServiceId, NTV1));
  const add = (
    mirakcServiceId: number,
    name: string,
    group: { type: 'GR'; channel: string },
    logoId: number | null,
  ) => ({
    networkId: Math.floor(mirakcServiceId / 100000),
    serviceId: mirakcServiceId % 100000,
    mirakcServiceId,
    name,
    type: group.type,
    channel: group.channel,
    transportGroup: `${group.type}${group.channel}`,
    logoId,
  });
  await db
    .insert(channels)
    .values([
      add(NTV2, '日テレ２', { type: 'GR', channel: '25' }, 17),
      add(EX1, 'テレ朝１', { type: 'GR', channel: '24' }, 1),
      add(EX2, 'テレ朝２', { type: 'GR', channel: '24' }, 2),
      add(EX3, 'テレ朝３', { type: 'GR', channel: '24' }, 3),
      add(NHK1, 'NHK総合１', { type: 'GR', channel: '27' }, 0),
      add(TBS, 'TBS', { type: 'GR', channel: '22' }, null),
    ]);
  const [host] = await db
    .insert(tunerHosts)
    .values({ name: 'local', kind: 'local' })
    .returning({ id: tunerHosts.id });
  if (host === undefined) throw new Error('準備に失敗した');
  await db
    .insert(tuners)
    .values({ hostId: host.id, name: 'pt3-t3', band: 'gr', role: 'reserve', command: 'x' });
}, 240_000);

afterAll(async () => {
  await a.stop();
  await b.stop();
  await world.stop();
  await rm(dir, { recursive: true, force: true });
}, 60_000);

beforeEach(async () => {
  await world.reset();
  await world.db.delete(stationLogos);
  a.reset();
  b.reset();
  // 日テレの全録の録画（30分）。切り出しはそのまま返す
  a.addRecorder({
    name: RECORDER,
    serviceId: 1040,
    networkId: 32738,
    mirakcServiceId: NTV1,
    records: [record(1000, 5 * MIN), record(2000), record(3000)],
  });
  a.streams.set(`${RECORDER}/2000`, Buffer.alloc(188 * 20, 0x47));
  a.streams.set(`${RECORDER}/3000`, Buffer.alloc(188 * 20, 0x47));
});

afterEach(() => {
  if (originalLogoLines === undefined) delete process.env.FAKE_LOGO_LINES_FILE;
  else process.env.FAKE_LOGO_LINES_FILE = originalLogoLines;
});

describe('全録の局の電波（録画の切り出しから。チューナーを使わない）', () => {
  it('表示向けのロゴが届いたら完了にして、届いた分を保存する', async () => {
    await fakeLogos(
      logoLine({ nid: 32738, id: 17, type: 0, version: 9 }),
      logoLine({ nid: 32738, id: 17, type: 1, version: 9 }),
      logoLine({ nid: 32738, id: 17, type: 5, version: 9 }),
      logoLine({ nid: 32738, id: 17, type: 3, version: 9 }),
    );
    const result = await runLogosJob(deps(), { transportGroup: 'GR25' });
    expect(result.summary).toMatchObject({
      transportGroup: 'GR25',
      outcome: 'complete',
      source: 'timeshift',
      saved: 3,
      missing: 0,
    });
    // 5が届いた時点で完了にして止める（3は読まない）
    expect((await rows()).map((r) => [r.networkId, r.logoId, r.logoType, r.logoVersion])).toEqual([
      [32738, 17, 0, 9],
      [32738, 17, 1, 9],
      [32738, 17, 5, 9],
    ]);
    // 受信（B）は使わず、録画の切り出しだけを読む。1周が入る長さ（10分以上）の録画から
    expect(b.channelStreamRequests).toEqual([]);
    expect(a.streamRequests).toBe(1);
    expect(await attemptOf('GR25')).toMatchObject({ outcome: 'complete' });
  });

  it('同じロゴを集め直したら、種類ごとに1行のまま版と中身を入れ替える', async () => {
    await fakeLogos(logoLine({ nid: 32738, id: 17, type: 5, version: 9, seed: 1 }));
    await runLogosJob(deps(), { transportGroup: 'GR25' });
    const [before] = await rows();
    await fakeLogos(logoLine({ nid: 32738, id: 17, type: 5, version: 10, seed: 2 }));
    await runLogosJob(deps({ now: () => jst('2026-12-07T14:00') }), { transportGroup: 'GR25' });
    const after = await rows();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ logoVersion: 10 });
    expect(after[0]?.png.equals(before?.png ?? Buffer.alloc(0))).toBe(false);
    expect(after[0]?.collectedAt.getTime()).toBeGreaterThan(before?.collectedAt.getTime() ?? 0);
  });

  it('録画が1本もなければ（まだ録っていない）、受信を使わずに「受信できなかった」として記録する', async () => {
    a.recorders.clear();
    const result = await runLogosJob(deps(), { transportGroup: 'GR25' });
    expect(result.summary).toMatchObject({ outcome: 'unavailable', saved: 0 });
    expect(b.channelStreamRequests).toEqual([]);
    expect(await attemptOf('GR25')).toMatchObject({ outcome: 'unavailable' });
  });

  it('1周が入らない短い録画しかなくても、あるものから試す', async () => {
    a.recorders.get(RECORDER)?.records.splice(1);
    a.streams.set(`${RECORDER}/1000`, Buffer.alloc(188 * 20, 0x47));
    await fakeLogos(logoLine({ nid: 32738, id: 17, type: 3, version: 9 }));
    const result = await runLogosJob(deps(), { transportGroup: 'GR25' });
    expect(result.summary).toMatchObject({ outcome: 'complete', saved: 1 });
  });
});

describe('全録していない局の電波（予約・視聴用の受信から）', () => {
  it('サブチャンネルごとに別のロゴ（テレ朝の1、2、3）がそろうまで受信し、そろったら受信を切る', async () => {
    b.channelStreams.set('GR/24', { hang: true });
    await fakeLogos(
      logoLine({ nid: 32741, id: 3, type: 5, version: 3 }),
      logoLine({ nid: 32741, id: 2, type: 5, version: 3 }),
      logoLine({ nid: 32741, id: 1, type: 3, version: 3 }),
    );
    const result = await runLogosJob(deps(), { transportGroup: 'GR24' });
    expect(result.summary).toMatchObject({
      outcome: 'complete',
      source: 'reserve',
      saved: 3,
      missing: 0,
    });
    // 復号なし（decode=0）で受信した。収集が終わったら、受信（接続）を閉じている
    expect(b.channelStreamRequests).toEqual(['GR/24?decode=0']);
    await until(() => b.channelStreamClosed === 1, '受信の接続を閉じる');
    expect((await rows()).map((r) => [r.logoId, r.logoType])).toEqual([
      [1, 3],
      [2, 5],
      [3, 5],
    ]);
  });

  it('時間内にそろわなければ、届いた分だけ保存して打ち切る（ロゴが足りない局はそのまま）', async () => {
    b.channelStreams.set('GR/24', { hang: true });
    await fakeLogos(
      logoLine({ nid: 32741, id: 1, type: 5, version: 3 }),
      logoLine({ nid: 32741, id: 2, type: 5, version: 3 }),
    );
    const started = Date.now();
    const result = await runLogosJob(deps(), { transportGroup: 'GR24' }, { timeoutMs: 600 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result.summary).toMatchObject({
      outcome: 'timeout',
      end: 'timeout',
      saved: 2,
      missing: 1,
    });
    await until(() => b.channelStreamClosed === 1, '受信の接続を閉じる');
    expect(await attemptOf('GR24')).toMatchObject({ outcome: 'timeout' });
  });

  it('チューナーを取れない（503）ときは、失敗にせず「受信できなかった」として記録する', async () => {
    b.channelStreams.set('GR/24', { status: 503 });
    const result = await runLogosJob(deps(), { transportGroup: 'GR24' });
    expect(result.summary).toMatchObject({ outcome: 'unavailable', saved: 0 });
    expect(await rows()).toEqual([]);
    expect(await attemptOf('GR24')).toMatchObject({ outcome: 'unavailable' });
  });

  it('予約・視聴用がない（接続先を指定していない）ときも、失敗にならない', async () => {
    const withoutB = depsWithout('clientB');
    const result = await runLogosJob(withoutB, { transportGroup: 'GR24' });
    expect(result.summary).toMatchObject({ outcome: 'unavailable' });
  });

  it('NHKのロゴID 0も、ロゴなしではなく0番のロゴとして集める', async () => {
    b.channelStreams.set('GR/27', { hang: true });
    await fakeLogos(logoLine({ nid: 32736, id: 0, type: 5, version: 2 }));
    const result = await runLogosJob(deps(), { transportGroup: 'GR27' });
    expect(result.summary).toMatchObject({ outcome: 'complete', saved: 1 });
    expect((await rows()).map((r) => [r.networkId, r.logoId])).toEqual([[32736, 0]]);
  });

  it('collect-logosが何も出さずに終わったら（ロゴがない放送）、時間切れ扱いで間隔をあけて見直す', async () => {
    b.channelStreams.set('GR/27', { body: Buffer.alloc(188 * 10) });
    await fakeLogos();
    const result = await runLogosJob(deps(), { transportGroup: 'GR27' });
    expect(result.summary).toMatchObject({ outcome: 'timeout', end: 'eof', saved: 0, missing: 1 });
  });
});

describe('どの電波を集めるか（定期の確認）', () => {
  beforeEach(() => {
    b.channelStreams.set('GR/24', { body: Buffer.alloc(188 * 10) });
    b.channelStreams.set('GR/27', { body: Buffer.alloc(188 * 10) });
  });

  it('チューナーを使わない電波を先に、次に受信を使う電波を順に。そろったら何もしない', async () => {
    const picked: (string | null)[] = [];
    const next = async (now = jst('2026-11-07T14:00')) => {
      await fakeLogos(
        logoLine({ nid: 32738, id: 17, type: 5 }),
        logoLine({ nid: 32741, id: 1, type: 5 }),
        logoLine({ nid: 32741, id: 2, type: 5 }),
        logoLine({ nid: 32741, id: 3, type: 5 }),
        logoLine({ nid: 32736, id: 0, type: 5 }),
      );
      const result = await runLogosJob(deps({ now: () => now }), { transportGroup: null });
      picked.push(result.summary?.transportGroup ?? null);
      return result;
    };
    await next();
    await next();
    await next();
    const last = await next();
    expect(picked).toEqual(['GR25', 'GR24', 'GR27', null]);
    expect(last.skipped).toBe('not-due');
    // ロゴのIDが分からない局（TBS）の電波は、対象にならない
    expect((await rows()).map((r) => r.networkId)).toEqual([32736, 32738, 32741, 32741, 32741]);
  });

  it('受信を使う電波は、Bの番組情報の収集（毎時41分前後）を避ける。全録の電波は時刻に関係なく', async () => {
    await fakeLogos(
      logoLine({ nid: 32738, id: 17, type: 5 }),
      logoLine({ nid: 32741, id: 1, type: 5 }),
    );
    const busy = deps({ now: () => jst('2026-11-07T14:45') });
    const first = await runLogosJob(busy, { transportGroup: null });
    expect(first.summary?.transportGroup).toBe('GR25');
    const second = await runLogosJob(busy, { transportGroup: null });
    expect(second.skipped).toBe('not-due');
    expect(b.channelStreamRequests).toEqual([]);
    // 収集と重ならない時刻になれば、受信を使う電波も集める
    const later = await runLogosJob(deps({ now: () => jst('2026-11-07T15:05') }), {
      transportGroup: null,
    });
    expect(later.summary?.transportGroup).toBe('GR24');
  });

  it('Bでジョブ（番組情報の収集など）が動いていれば、受信を使う電波は見送り、しばらく使わない', async () => {
    await fakeLogos(
      logoLine({ nid: 32738, id: 17, type: 5 }),
      logoLine({ nid: 32741, id: 1, type: 5 }),
    );
    b.tuners = [
      {
        index: 0,
        name: 'pt3-t3',
        types: ['GR'],
        isAvailable: true,
        users: [{ id: 'job:epg.update-schedules', priority: -1 }],
      },
    ];
    const first = await runLogosJob(deps(), { transportGroup: null });
    expect(first.summary?.transportGroup).toBe('GR25');
    const second = await runLogosJob(deps(), { transportGroup: null });
    expect(second.skipped).toBe('not-due');
    expect(b.channelStreamRequests).toEqual([]);
    // ジョブが電波の合間でも（利用者がいない）、見た印が消えるまでは使わない
    b.tuners = [];
    expect((await runLogosJob(deps(), { transportGroup: null })).skipped).toBe('not-due');
    await world.redis.del(redisKeys.logosBJobSeen);
    expect((await runLogosJob(deps(), { transportGroup: null })).summary?.transportGroup).toBe(
      'GR24',
    );
  });

  it('Bの番組情報のジョブのcommandが10分以内に動いた印（job-seen）があれば、受信を使う電波は見送る', async () => {
    await fakeLogos(
      logoLine({ nid: 32738, id: 17, type: 5 }),
      logoLine({ nid: 32741, id: 1, type: 5 }),
    );
    const stateDir = await mkdtemp(join(tmpdir(), 'mirune-logos-b-'));
    try {
      await mkdir(join(stateDir, 'mirune-epg'));
      const seen = join(stateDir, 'mirune-epg', 'job-seen');
      await writeFile(seen, '');
      const at = jst('2026-11-07T14:00');
      await utimes(seen, at, new Date(at.getTime() - 5 * 60_000));
      const withState = deps({ mirakcBStateDir: stateDir });
      expect((await runLogosJob(withState, { transportGroup: null })).summary?.transportGroup).toBe(
        'GR25',
      );
      expect((await runLogosJob(withState, { transportGroup: null })).skipped).toBe('not-due');
      // 印が古ければ（11分前）、受信を使う
      await utimes(seen, at, new Date(at.getTime() - 11 * 60_000));
      expect((await runLogosJob(withState, { transportGroup: null })).summary?.transportGroup).toBe(
        'GR24',
      );
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it('予約・視聴用がない、または受けられない種類の電波は選ばない', async () => {
    const withoutB = depsWithout('clientB');
    await fakeLogos(logoLine({ nid: 32738, id: 17, type: 5 }));
    expect((await runLogosJob(withoutB, { transportGroup: null })).summary?.transportGroup).toBe(
      'GR25',
    );
    expect((await runLogosJob(withoutB, { transportGroup: null })).skipped).toBe('not-due');
  });

  it('受信できなかった電波は1時間後に、集めきれなかった電波は12時間後にやり直す', async () => {
    b.channelStreams.set('GR/24', { status: 503 });
    await fakeLogos(logoLine({ nid: 32738, id: 17, type: 5 }));
    // GR25（全録）は先に済ませる
    await runLogosJob(deps(), { transportGroup: null });
    const at = (text: string) => deps({ now: () => jst(text) });
    expect(
      (await runLogosJob(at('2026-11-07T14:00'), { transportGroup: null })).summary,
    ).toMatchObject({ transportGroup: 'GR24', outcome: 'unavailable' });
    // 20分後はまだ。ただしGR27は初めてなので先に進む
    expect(
      (await runLogosJob(at('2026-11-07T14:20'), { transportGroup: null })).summary?.transportGroup,
    ).toBe('GR27');
    expect((await runLogosJob(at('2026-11-07T14:21'), { transportGroup: null })).skipped).toBe(
      'not-due',
    );
    // 1時間あけるとGR24がまた対象になる
    expect(
      (await runLogosJob(at('2026-11-07T15:05'), { transportGroup: null })).summary?.transportGroup,
    ).toBe('GR24');
  });
});

describe('同時に走らない・走らせない', () => {
  it('別の収集が動いているとき（ロックがあるとき）は、何もせずに戻る', async () => {
    await world.redis.set(redisKeys.logosLock, 'someone', 'PX', 60_000);
    const result = await runLogosJob(deps(), { transportGroup: 'GR25' });
    expect(result).toEqual({ summary: null, skipped: 'locked' });
    expect(a.streamRequests).toBe(0);
  });

  it('同時に2つ呼ばれても、受信は1つだけ。終わったらロックを返す', async () => {
    b.channelStreams.set('GR/24', { hang: true });
    await fakeLogos();
    const first = runLogosJob(deps(), { transportGroup: 'GR24' }, { timeoutMs: 800 });
    await until(() => b.channelStreamRequests.length === 1, '最初の受信が始まる');
    const second = await runLogosJob(deps(), { transportGroup: 'GR27' });
    expect(second.skipped).toBe('locked');
    expect((await first).summary?.outcome).toBe('timeout');
    expect(await world.redis.get(redisKeys.logosLock)).toBeNull();
    expect(b.channelStreamRequests).toEqual(['GR/24?decode=0']);
  });

  it('mirakc-aribがなければ集めない（番組表はロゴなしのまま）', async () => {
    const withoutTool = depsWithout('mirakcAribPath');
    expect(await runLogosJob(withoutTool, { transportGroup: 'GR25' })).toEqual({
      summary: null,
      skipped: 'no-tool',
    });
  });

  it('局ロゴのIDのある局がない電波を指されたら、何もしない', async () => {
    expect((await runLogosJob(deps(), { transportGroup: 'GR22' })).skipped).toBe('unknown-group');
  });
});

describe('coordinatorの定期の確認', () => {
  it('起動すると、集めに行く時期の電波（全録の局）のロゴを集める', async () => {
    await fakeLogos(logoLine({ nid: 32738, id: 17, type: 5, version: 4 }));
    const coordinator = createCoordinator({
      databaseUrl: world.databaseUrl,
      redisUrl: world.redisUrl,
      mirakcABaseUrl: aUrl,
      workerName: 'test-logos',
      log: pino({ level: 'silent' }),
      mirakcAribPath: fakeArib,
      timings: {
        reconcileIntervalMs: 60 * MIN,
        epgIntervalMs: 60 * MIN,
        reconcileDebounceMs: 30,
        epgDebounceMs: 30,
        sseBackoffMinMs: 30,
        sseBackoffMaxMs: 100,
        lockTtlMs: 3_000,
        logosIntervalMs: 200,
      },
    });
    try {
      await coordinator.whenActive();
      const got = await until(async () => {
        const list = await rows();
        return list.length > 0 ? list : false;
      }, '局ロゴが保存される');
      expect(got[0]).toMatchObject({ networkId: 32738, logoId: 17, logoType: 5, logoVersion: 4 });
    } finally {
      await coordinator.stop();
    }
  });
});
