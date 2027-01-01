import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { channels, notifications, tunerHosts, tuners, writeSetting } from '@mirune/shared/db';
import { createMirakcClient } from '@mirune/shared/mirakc';
import { redisKeys } from '@mirune/shared/queue';
import { MockMirakc } from '../../testing/mock-mirakc';
import { type World, startWorld } from '../../testing/world';
import { runHealth } from './health';

/*
 * チューナーのあるマシンの停止の検知（host-health.ts）の結合テスト：本物のPostgres・Redisとモックのmirakc。
 * ネットワーク越しのマシンはもう1つのモック（/api/version に答える）で、止めるときはapiDownにする。
 * 時計は差し替えて、「5分続いたら」をすばやく確かめる。
 */

const MIN = 60_000;
const RECORDER = 'ch_3273801040';

let world: World;
let local: MockMirakc;
let localUrl: string;
let remote: MockMirakc;
let remoteUrl: string;
let stateDir: string;
let stateDirB: string;
let clock: number;

beforeAll(async () => {
  world = await startWorld();
  local = new MockMirakc();
  localUrl = await local.start();
  remote = new MockMirakc();
  remoteUrl = await remote.start();
}, 240_000);

afterAll(async () => {
  await local.stop();
  await remote.stop();
  await world.stop();
}, 60_000);

let remoteHostId: number;
let localHostId: number;

beforeEach(async () => {
  await world.reset();
  local.reset();
  remote.reset();
  local.addRecorder({
    name: RECORDER,
    serviceId: 1040,
    networkId: 32738,
    mirakcServiceId: 3273801040,
    recording: true,
  });
  stateDir = await mkdtemp(join(tmpdir(), 'mirune-host-state-'));
  stateDirB = await mkdtemp(join(tmpdir(), 'mirune-host-state-b-'));
  clock = Date.parse('2026-11-07T12:00:00+09:00');
});

afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
  await rm(stateDirB, { recursive: true, force: true });
  await world.db.delete(tuners);
  await world.db.delete(tunerHosts);
  await world.db.update(channels).set({ timeshiftEnabled: true });
});

/** ネットワーク越しのマシンを1台（地デジのチューナー1台）。roleで使い方を変える */
async function addRemote(role: 'timeshift' | 'reserve' | 'unused' = 'timeshift') {
  const [host] = await world.db
    .insert(tunerHosts)
    .values({
      name: 'tuner-pc',
      kind: 'mirakurun',
      baseUrl: remoteUrl,
      displayName: 'チューナーPC',
    })
    .returning();
  await world.db.insert(tuners).values({
    hostId: host!.id,
    name: 't1',
    band: 'gr',
    role,
    remoteIndex: 0,
    sortOrder: 1,
  });
  remoteHostId = host!.id;
}

/** このマシン（local）。全録用1台と、予約・視聴用1台 */
async function addLocal(options: { timeshift: boolean; reserve: boolean }) {
  const [host] = await world.db
    .insert(tunerHosts)
    .values({ name: 'local', kind: 'local' })
    .returning();
  const rows = [];
  if (options.timeshift) {
    rows.push({
      hostId: host!.id,
      name: 'pt3-t1',
      band: 'gr' as const,
      role: 'timeshift' as const,
      command: 'recpt1 --device /dev/pt3video2 {{{channel}}} {{{duration}}} -',
      sortOrder: 1,
    });
  }
  if (options.reserve) {
    rows.push({
      hostId: host!.id,
      name: 'pt3-t3',
      band: 'gr' as const,
      role: 'reserve' as const,
      command: 'recpt1 --device /dev/pt3video0 {{{channel}}} {{{duration}}} -',
      sortOrder: 2,
    });
  }
  await world.db.insert(tuners).values(rows);
  localHostId = host!.id;
}

const deadClient = () => createMirakcClient({ baseUrl: 'http://127.0.0.1:9', timeoutMs: 500 });

const deps = (overrides: { clientB?: 'alive' | 'dead' | 'none' } = {}) =>
  world.deps({
    client: createMirakcClient({ baseUrl: localUrl, timeoutMs: 3_000 }),
    ...(overrides.clientB === 'alive'
      ? { clientB: createMirakcClient({ baseUrl: localUrl, timeoutMs: 3_000 }) }
      : overrides.clientB === 'dead'
        ? { clientB: deadClient() }
        : {}),
    mirakcABaseUrl: localUrl,
    now: () => new Date(clock),
    mirakcStateDir: stateDir,
    mirakcBStateDir: stateDirB,
  });
const advance = (minutes: number) => {
  clock += minutes * MIN;
};
const check = (options: { clientB?: 'alive' | 'dead' | 'none' } = {}) => runHealth(deps(options));
const rows = () => world.db.select().from(notifications).orderBy(notifications.id);
const kinds = async () => (await rows()).map((row) => row.kind);
const hostRow = async (id: number) => {
  const [row] = await world.db.select().from(tunerHosts).where(eq(tunerHosts.id, id));
  return row!;
};
const stateExists = async (id: number) =>
  (await world.redis.exists(redisKeys.healthHost(id))) === 1;

/** 通知の本文の決まり：ですます調で「。」で終わり、内部用語を出さない */
function expectPlainMessage(message: string) {
  expect(message.endsWith('。')).toBe(true);
  expect(message).not.toMatch(/ring|mirakc|mirakurun|json|recorder|HEVC|TS\b|tuner-pc/i);
}

describe('ネットワーク越しのマシンの停止', () => {
  it('応答している間は、状態をonlineにして最後の確認の時刻を書く。通知はしない', async () => {
    await addRemote();
    for (let i = 0; i < 4; i += 1) {
      const summary = await check();
      expect(summary.hosts).toMatchObject({ checked: 1, offline: 0, downNotified: 0 });
      advance(1);
    }
    const host = await hostRow(remoteHostId);
    expect(host.status).toBe('online');
    expect(host.lastSeenAt?.getTime()).toBe(clock - MIN);
    expect(await rows()).toHaveLength(0);
    expect(await stateExists(remoteHostId)).toBe(false);
  });

  it('応答しない状態が5分続くまでは通知せず、状態も書き換えない', async () => {
    await addRemote();
    await check();
    remote.apiDown = true;
    for (let i = 0; i < 5; i += 1) {
      advance(1);
      const summary = await check();
      // 最初の失敗から4分まで（5回目の確認まで）は停止と見なさない
      expect(summary.hosts.offline).toBe(0);
    }
    expect((await hostRow(remoteHostId)).status).toBe('online');
    expect(await rows()).toHaveLength(0);
    expect(await stateExists(remoteHostId)).toBe(true);
  });

  it('5分続いたらofflineにして通知する。その局の名前と、割り当てを変える案内を添える', async () => {
    await addRemote();
    await check();
    remote.apiDown = true;
    advance(1);
    await check(); // 失敗の最初
    advance(5);
    const summary = await check();
    expect(summary.hosts).toMatchObject({ offline: 1, downNotified: 1 });
    expect((await hostRow(remoteHostId)).status).toBe('offline');

    const [row] = await rows();
    expect(row).toMatchObject({ kind: 'host_down', severity: 'error', sentAt: null });
    expect(row?.message).toContain('チューナーPC');
    expect(row?.message).toContain('日テレ１');
    expect(row?.message).toContain('約5分');
    expect(row?.message).toContain('全録の設定');
    expectPlainMessage(row?.message ?? '');
    expect(row?.payload).toMatchObject({ hostId: remoteHostId, channels: ['日テレ１'] });
  });

  it('接続できない（ポートが閉じている）ときも停止と見なす', async () => {
    await addRemote();
    const [host] = await world.db.select().from(tunerHosts);
    await world.db
      .update(tunerHosts)
      .set({ baseUrl: 'http://127.0.0.1:9' })
      .where(eq(tunerHosts.id, host!.id));
    await check();
    advance(5);
    await check();
    expect(await kinds()).toEqual(['host_down']);
  });

  it('戻ったらhost_recoveredを1回だけ出し、停止していた長さを添える。状態はonlineに戻る', async () => {
    await addRemote();
    remote.apiDown = true;
    await check();
    advance(5);
    await check();
    advance(7);
    await check();

    remote.apiDown = false;
    advance(1);
    const summary = await check();
    expect(summary.hosts.recoveredNotified).toBe(1);
    const all = await rows();
    expect(all.map((row) => row.kind)).toEqual(['host_down', 'host_recovered']);
    expect(all[1]).toMatchObject({ severity: 'info' });
    expect(all[1]?.message).toContain('約13分');
    expectPlainMessage(all[1]?.message ?? '');
    expect((await hostRow(remoteHostId)).status).toBe('online');
    expect(await stateExists(remoteHostId)).toBe(false);

    for (let i = 0; i < 3; i += 1) {
      advance(1);
      await check();
    }
    expect(await kinds()).toEqual(['host_down', 'host_recovered']);
  });

  it('再起動のような短い停止（しきい値に届かない）は、通知も回復の通知も出さない', async () => {
    await addRemote();
    await check();
    remote.apiDown = true;
    for (let i = 0; i < 4; i += 1) {
      advance(1);
      await check();
    }
    remote.apiDown = false;
    advance(1);
    await check();
    advance(10);
    await check();
    expect(await rows()).toHaveLength(0);
    expect((await hostRow(remoteHostId)).status).toBe('online');
    expect(await stateExists(remoteHostId)).toBe(false);
  });

  it('途中で一度応答すれば、数え直す', async () => {
    await addRemote();
    remote.apiDown = true;
    await check();
    advance(4);
    await check();
    remote.apiDown = false;
    advance(1);
    await check();
    remote.apiDown = true;
    advance(1);
    await check();
    advance(4);
    await check();
    expect(await rows()).toHaveLength(0);
    advance(1);
    await check();
    expect(await kinds()).toEqual(['host_down']);
  });

  it('しきい値は設定（health.host_down_minutes）で変えられる', async () => {
    await addRemote();
    await writeSetting(world.db, 'health.host_down_minutes', 10);
    remote.apiDown = true;
    await check();
    advance(9);
    await check();
    expect(await rows()).toHaveLength(0);
    advance(1);
    await check();
    expect(await kinds()).toEqual(['host_down']);
  });

  it('止まりが続く間は、クールダウン（30分）が明けるたびに出す。別の止まりは別に通知する', async () => {
    await addRemote();
    remote.apiDown = true;
    await check();
    advance(5);
    await check();
    for (let i = 0; i < 5; i += 1) {
      advance(1);
      await check();
    }
    expect(await kinds()).toEqual(['host_down']);

    const [first] = await rows();
    await world.redis.del(redisKeys.notifyCooldown(first!.dedupeKey));
    advance(30);
    await check();
    expect(await kinds()).toEqual(['host_down', 'host_down']);

    remote.apiDown = false;
    advance(1);
    await check();
    remote.apiDown = true;
    advance(1);
    await check();
    advance(5);
    await check();
    expect(await kinds()).toEqual(['host_down', 'host_down', 'host_recovered', 'host_down']);
  });

  it('coordinatorが長く止まっていたあとは、数え始めからやり直す', async () => {
    await addRemote();
    remote.apiDown = true;
    await check();
    advance(60);
    await check();
    expect(await rows()).toHaveLength(0);
    advance(5);
    await check();
    expect(await kinds()).toEqual(['host_down']);
  });

  it('チューナーを全部「使わない」にしたマシンは、止まっても状態を書くだけで通知しない', async () => {
    await addRemote('unused');
    remote.apiDown = true;
    await check();
    advance(5);
    const summary = await check();
    expect(summary.hosts).toMatchObject({ offline: 1, downNotified: 0 });
    expect((await hostRow(remoteHostId)).status).toBe('offline');
    expect(await rows()).toHaveLength(0);

    remote.apiDown = false;
    advance(1);
    await check();
    expect(await rows()).toHaveLength(0);
    expect((await hostRow(remoteHostId)).status).toBe('online');
  });

  it('全録する局に割り当てていないチューナーだけのマシンは、通知しない（初期設定の途中など）', async () => {
    await addRemote();
    await world.db.update(channels).set({ timeshiftEnabled: false });
    remote.apiDown = true;
    await check();
    advance(5);
    await check();
    expect(await rows()).toHaveLength(0);
    expect((await hostRow(remoteHostId)).status).toBe('offline');
  });

  it('予約・視聴用のチューナーのマシンが止まったら、予約録画とライブ視聴への影響を知らせる', async () => {
    await addRemote('reserve');
    remote.apiDown = true;
    await check();
    advance(5);
    await check();
    const [row] = await rows();
    expect(row?.kind).toBe('host_down');
    expect(row?.message).toContain('予約録画とライブ視聴');
    expect(row?.message).not.toContain('全録が止まっている');
    expectPlainMessage(row?.message ?? '');
  });

  it('答えていても、使っているチューナーが使用できない状態が5分続いたら知らせる。戻ったら回復を知らせる', async () => {
    // Mirakurunでチューナーのプロセスが固まった形：APIは答え、チューナーはisAvailableがfalse
    await addRemote('reserve');
    remote.tuners = [{ index: 0, name: 'MLT', types: ['GR'], isAvailable: false }];
    await check();
    advance(5);
    const summary = await check();
    expect(summary.hosts).toMatchObject({ offline: 1, downNotified: 1 });
    expect((await hostRow(remoteHostId)).status).toBe('offline');
    const [down] = await rows();
    expect(down?.kind).toBe('host_down');
    expect(down?.message).toContain(
      '「チューナーPC」のチューナーが使用できない状態になってから、約5分',
    );
    expect(down?.message).toContain('予約録画とライブ視聴');
    expect(down?.message).toContain('再起動');
    expectPlainMessage(down?.message ?? '');
    expect(down?.payload).toMatchObject({ hostId: remoteHostId, tunersStuck: true });

    remote.tuners = [{ index: 0, name: 'MLT', types: ['GR'], isAvailable: true }];
    advance(1);
    await check();
    const all = await rows();
    expect(all.map((row) => row.kind)).toEqual(['host_down', 'host_recovered']);
    expect(all[1]?.message).toContain('「チューナーPC」のチューナーが使用できるようになりました。');
    expectPlainMessage(all[1]?.message ?? '');
    expect((await hostRow(remoteHostId)).status).toBe('online');
  });

  it('使えないのが、Miruneが使っていないチューナーのみなら、止まりと見なさない', async () => {
    await addRemote('reserve');
    remote.tuners = [
      { index: 0, name: 'MLT', types: ['GR'], isAvailable: true },
      { index: 1, name: 'other', types: ['GR'], isFault: true },
    ];
    await check();
    advance(6);
    const summary = await check();
    expect(summary.hosts.offline).toBe(0);
    expect(await rows()).toHaveLength(0);
    expect(await stateExists(remoteHostId)).toBe(false);
  });

  it('ロックを持つ側がいれば何もしない。同時に走らせても通知は1つだけ', async () => {
    await addRemote();
    remote.apiDown = true;
    await check();
    advance(5);
    const results = await Promise.all([check(), check(), check()]);
    expect(results.some((r) => r.hosts.downNotified === 1)).toBe(true);
    expect(await kinds()).toEqual(['host_down']);
  });
});

describe('全録の停止の通知との重なり', () => {
  it('原因のマシンが止まっているあいだは、全録の停止の通知を出さない（マシンの通知に任せる）', async () => {
    await addRemote();
    await check();
    remote.apiDown = true;
    local.recorders.get(RECORDER)!.recording = false;
    await check();
    advance(3);
    // 全録の停止のしきい値（3分）には届くが、マシンが原因と分かるので出さない
    const early = await check();
    expect(early.heldByHost).toBe(true);
    expect(await rows()).toHaveLength(0);

    advance(2);
    await check();
    expect(await kinds()).toEqual(['host_down']);
  });

  it('マシンが戻っても録画が戻らなければ、そのとき全録の停止を通知する', async () => {
    await addRemote();
    await check();
    remote.apiDown = true;
    local.recorders.get(RECORDER)!.recording = false;
    await check();
    advance(5);
    await check();
    expect(await kinds()).toEqual(['host_down']);

    remote.apiDown = false;
    advance(1);
    await check();
    expect(await kinds()).toEqual(['host_down', 'host_recovered', 'recording_down']);
  });

  it('マシンが原因ではない停止（応答しているマシンの局）は、これまでどおり通知する', async () => {
    await addRemote();
    local.recorders.get(RECORDER)!.recording = false;
    await check();
    advance(3);
    const summary = await check();
    expect(summary.heldByHost).toBe(false);
    expect(await kinds()).toEqual(['recording_down']);
  });
});

describe('このマシン（local）', () => {
  it('全録のmirakcだけが応答しないときは、状態をofflineにするだけで、マシンの通知は出さない', async () => {
    await addLocal({ timeshift: true, reserve: false });
    local.apiDown = true;
    await check();
    advance(5);
    const summary = await check();
    expect(summary.hosts).toMatchObject({ offline: 1, downNotified: 0 });
    expect((await hostRow(localHostId)).status).toBe('offline');
    // 全録の停止はhealthのrecording_downが知らせる
    expect(await kinds()).toEqual(['recording_down']);

    local.apiDown = false;
    advance(1);
    await check();
    expect((await hostRow(localHostId)).status).toBe('online');
    expect(await kinds()).toEqual(['recording_down', 'recording_recovered']);
  });

  it('予約・視聴側が応答しないときは、予約録画とライブ視聴への影響を知らせる', async () => {
    await addLocal({ timeshift: true, reserve: true });
    await check({ clientB: 'dead' });
    advance(4);
    await check({ clientB: 'dead' });
    expect(await rows()).toHaveLength(0);
    advance(1);
    await check({ clientB: 'dead' });
    const [row] = await rows();
    expect(row).toMatchObject({ kind: 'host_down' });
    expect(row?.message).toContain('このマシン（録画サーバー）');
    expect(row?.message).toContain('予約録画とライブ視聴');
    expectPlainMessage(row?.message ?? '');
    expect((await hostRow(localHostId)).status).toBe('offline');

    advance(1);
    await check({ clientB: 'alive' });
    expect(await kinds()).toEqual(['host_down', 'host_recovered']);
    expect((await hostRow(localHostId)).status).toBe('online');
  });

  it('設定の反映中（reloadの合図）のmirakcの再起動は、停止と見なさない', async () => {
    await addLocal({ timeshift: true, reserve: true });
    await writeFile(join(stateDirB, 'reload'), '');
    await check({ clientB: 'dead' });
    for (let i = 0; i < 8; i += 1) {
      advance(1);
      await check({ clientB: 'dead' });
    }
    expect(await rows()).toHaveLength(0);
    expect((await hostRow(localHostId)).status).not.toBe('offline');
  });

  it('反映の結果が出てから、しきい値の間は数え始めない', async () => {
    await addLocal({ timeshift: true, reserve: true });
    await check({ clientB: 'dead' });
    advance(10);
    await writeFile(
      join(stateDirB, 'apply-result'),
      `status=started\nat=${Math.floor(clock / 1000)}\nmessage=反映した\n`,
    );
    await check({ clientB: 'dead' });
    advance(4);
    await check({ clientB: 'dead' });
    expect(await rows()).toHaveLength(0);
    advance(1);
    await check({ clientB: 'dead' });
    expect(await kinds()).toEqual(['host_down']);
  });

  it('予約・視聴のmirakcを用意しない構成（clientBなし）では、予約・視聴側を見ない', async () => {
    await addLocal({ timeshift: true, reserve: true });
    for (let i = 0; i < 8; i += 1) {
      await check({ clientB: 'none' });
      advance(1);
    }
    expect(await rows()).toHaveLength(0);
    expect((await hostRow(localHostId)).status).toBe('online');
  });

  it('全録する局がなければ（設定前）、mirakcが応答しなくても確認しない', async () => {
    await addLocal({ timeshift: true, reserve: false });
    await world.db.update(channels).set({ timeshiftEnabled: false });
    local.apiDown = true;
    for (let i = 0; i < 8; i += 1) {
      await check();
      advance(1);
    }
    expect(await rows()).toHaveLength(0);
    expect((await hostRow(localHostId)).status).toBe('unknown');
  });
});
