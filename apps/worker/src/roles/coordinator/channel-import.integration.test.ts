import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  channels,
  configRevisions,
  importServices,
  setupTasks,
  tunerHosts,
  tuners,
  writeSetting,
} from '@mirune/shared/db';
import { type SetupTaskParams, completeSetup, DEFAULT_SETUP_STATE } from '@mirune/shared/domain';
import { createMirakcClient } from '@mirune/shared/mirakc';
import { jobIds } from '@mirune/shared/queue';
import { fakeIsdb } from '../../testing/fake-isdb';
import { MockMirakc } from '../../testing/mock-mirakc';
import { type World, startWorld } from '../../testing/world';
import { runSetupTask } from './setup';

/*
 * 設定画面「マシンと保存先」の「局を取り込む」（docs/design/settings.md §11）。マシンが受けられる局を読み、選んだ放送の種類の局を
 * 取り込む。すでにある局は変えず、新しい局の並びは既存の後ろに付ける。全録（mirakc A）の設定は変わらず、予約・視聴（B）の設定が
 * 変わるときのみ、メンテナンス時刻に反映する版を作る。
 */

let world: World;
let mock: MockMirakc;
let mockBaseUrl: string;
let stateDir: string;

const gr = (id: number, serviceId: number, name: string, key: number, channel = '27') => ({
  id,
  networkId: 32736,
  serviceId,
  type: 1,
  name,
  remoteControlKeyId: key,
  channel: { type: 'GR', channel },
});
const bs = (serviceId: number, name: string, key: number, channel = 'BS15_0') => ({
  id: 4 * 100000 + serviceId,
  networkId: 4,
  serviceId,
  type: 1,
  name,
  remoteControlKeyId: key,
  channel: { type: 'BS', channel },
});
const cs = (serviceId: number, name: string) => ({
  id: 6 * 100000 + serviceId,
  networkId: 6,
  serviceId,
  type: 1,
  name,
  channel: { type: 'CS', channel: 'CS2' },
});

const remoteServices = [
  gr(3273601024, 1024, 'NHK総合１', 1),
  gr(3273601032, 1032, 'NHK教育１', 2),
  bs(101, 'NHKBS', 1),
  bs(103, 'NHKBSプレミアム', 3),
  bs(211, 'BS11', 11, 'BS19_0'),
  // 種類1でないもの（データ放送）は数えない
  { ...bs(800, 'データ', 1), type: 192 },
  cs(55, 'ディスカバリー'),
];

async function createTask(params: SetupTaskParams): Promise<number> {
  const { kind, ...rest } = params;
  const [row] = await world.db
    .insert(setupTasks)
    .values({ kind, params: rest })
    .returning({ id: setupTasks.id });
  if (row === undefined) throw new Error('作業の行');
  return row.id;
}

async function addRemoteHost(): Promise<number> {
  const [host] = await world.db
    .insert(tunerHosts)
    .values({ name: 'tuner-pc', kind: 'mirakurun', baseUrl: mockBaseUrl })
    .returning();
  if (host === undefined) throw new Error('host');
  return host.id;
}

/** このマシンに全録用（地デジ）と、予約・視聴用のチューナーを足す */
async function addLocalTuners(reserveBand: 'any' | 'gr' = 'any'): Promise<number> {
  const [host] = await world.db
    .insert(tunerHosts)
    .values({ name: 'local', kind: 'local' })
    .returning();
  if (host === undefined) throw new Error('host');
  await world.db.insert(tuners).values([
    {
      hostId: host.id,
      name: 't1',
      band: 'gr',
      role: 'timeshift',
      command: 'recdvb --dev 1 {{{channel}}} {{{duration}}} -',
      sortOrder: 1,
    },
    {
      hostId: host.id,
      name: 't2',
      band: reserveBand,
      role: 'reserve',
      command: 'recdvb --dev 2 {{{channel}}} {{{duration}}} -',
      sortOrder: 2,
    },
  ]);
  return host.id;
}

const fastIsdb = {
  pollMs: 30,
  scanTimeoutMs: 10_000,
  listTimeoutMs: 5_000,
  pickupTimeoutMs: 1_000,
};

const result = async (taskId: number) => {
  const [task] = await world.db.select().from(setupTasks).where(eq(setupTasks.id, taskId));
  return task;
};

async function markSetupDone() {
  await writeSetting(world.db, 'setup.wizard', completeSetup(DEFAULT_SETUP_STATE, new Date()));
}

beforeAll(async () => {
  world = await startWorld();
  mock = new MockMirakc();
  mockBaseUrl = await mock.start();
}, 240_000);

afterAll(async () => {
  await mock.stop();
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  await world.db.delete(setupTasks);
  await world.db.delete(configRevisions);
  await world.db.delete(channels);
  await world.db.delete(tuners);
  await world.db.delete(tunerHosts);
  mock.reset();
  mock.services = remoteServices;
  stateDir = await mkdtemp(join(tmpdir(), 'mirune-import-'));
});

afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

/** 既存の局：地デジ2局を並び順1・2で入れる（1局は全録中、物理チャンネルはマシン間で食い違わせる） */
async function seedExisting() {
  await world.db.insert(channels).values([
    {
      networkId: 32736,
      serviceId: 1024,
      mirakcServiceId: 3273601024,
      name: 'NHK総合１',
      type: 'GR',
      channel: '24',
      transportGroup: 'GR24',
      timeshiftEnabled: true,
      ringDays: '3',
      sortOrder: 1,
    },
    {
      networkId: 32738,
      serviceId: 1040,
      mirakcServiceId: 3273801040,
      name: '日テレ１',
      type: 'GR',
      channel: '25',
      transportGroup: 'GR25',
      sortOrder: 2,
    },
  ]);
}

describe('局を読む（read-channels）', () => {
  it('放送の種類ごとの局の数と、まだ取り込んでいない数を数える。何も書かない', async () => {
    await seedExisting();
    const hostId = await addRemoteHost();
    const taskId = await createTask({ kind: 'read-channels', hostId });
    const summary = await runSetupTask(world.deps(), taskId);
    expect(summary.outcome).toBe('done');
    expect((await result(taskId))?.result).toEqual({
      kind: 'read-channels',
      // 地デジ：NHK総合１（すでにある）とNHK教育１。BSは3局。CSは1局。データ放送は数えない
      total: { GR: 2, BS: 3, CS: 1 },
      added: { GR: 1, BS: 3, CS: 1 },
      source: 'list',
      lastScan: null,
    });
    expect(await world.db.select().from(channels)).toHaveLength(2);
  });

  it('つながらなければ失敗にする', async () => {
    const [host] = await world.db
      .insert(tunerHosts)
      .values({ name: 'gone', kind: 'mirakurun', baseUrl: 'http://127.0.0.1:1' })
      .returning();
    const taskId = await createTask({ kind: 'read-channels', hostId: host?.id ?? 0 });
    const summary = await runSetupTask(world.deps(), taskId);
    expect(summary.outcome).toBe('failed');
    expect(summary.reason).toContain('局の一覧を読めなかった');
  });

  it('このマシンは、全録している局があれば、録画サーバーのmirakcの一覧から読む（調べない）', async () => {
    await seedExisting();
    const hostId = await addLocalTuners();
    const fake = fakeIsdb(stateDir);
    try {
      const taskId = await createTask({ kind: 'read-channels', hostId });
      const summary = await runSetupTask(
        world.deps({
          client: createMirakcClient({ baseUrl: mockBaseUrl }),
          mirakcStateDir: stateDir,
        }),
        taskId,
      );
      expect(summary.outcome).toBe('done');
      expect((await result(taskId))?.result).toMatchObject({
        total: { GR: 2, BS: 3, CS: 1 },
        added: { GR: 1, BS: 3, CS: 1 },
        source: 'list',
        lastScan: null,
      });
      expect(fake.requests).toEqual([]);
    } finally {
      fake.stop();
    }
  });

  it('このマシンは、全録している局がなく録画中でもなければ、ISDBScannerで調べて数える。前の結果の要約も返す', async () => {
    const hostId = await addLocalTuners();
    const fake = fakeIsdb(stateDir);
    const deps = () =>
      world.deps({
        client: createMirakcClient({ baseUrl: mockBaseUrl }),
        mirakcStateDir: stateDir,
      });
    try {
      const taskId = await createTask({ kind: 'read-channels', hostId });
      expect((await runSetupTask(deps(), taskId, fastIsdb)).outcome).toBe('done');
      expect(fake.requests).toEqual(['list', 'scan']);
      expect((await result(taskId))?.result).toMatchObject({
        total: { GR: 3, BS: 2, CS: 1 },
        added: { GR: 3, BS: 2, CS: 1 },
        source: 'scan',
        lastScan: { counts: { GR: 3, BS: 2, CS: 1 }, by: 'web' },
      });
      // 調べ直さず、前の結果から数える・取り込む（source=last）
      fake.requests.length = 0;
      const lastTask = await createTask({ kind: 'read-channels', hostId, source: 'last' });
      await runSetupTask(deps(), lastTask, fastIsdb);
      expect((await result(lastTask))?.result).toMatchObject({ source: 'scan', total: { GR: 3 } });
      const importTask = await createTask({
        kind: 'import-channels',
        hostId,
        types: ['GR', 'BS'],
        source: 'last',
      });
      await runSetupTask(deps(), importTask, fastIsdb);
      expect((await result(importTask))?.result).toMatchObject({
        added: { GR: 3, BS: 2, CS: 0 },
      });
      expect(fake.requests).toEqual([]);
      expect(await world.db.select().from(channels)).toHaveLength(5);
    } finally {
      fake.stop();
    }
  });

  it('前の結果がなければsource=lastは失敗にする（種類no_previous_result）', async () => {
    const hostId = await addLocalTuners();
    const taskId = await createTask({ kind: 'read-channels', hostId, source: 'last' });
    const summary = await runSetupTask(world.deps({ mirakcStateDir: stateDir }), taskId, fastIsdb);
    expect(summary.outcome).toBe('failed');
    expect((await result(taskId))?.result).toEqual({
      kind: 'failed',
      reason: 'no_previous_result',
    });
  });
});

describe('局を取り込む（import-channels）', () => {
  it('選んだ放送のみを、既存の局の後ろに付けて取り込む。既存の局は変えない。全録はオフ', async () => {
    await seedExisting();
    const hostId = await addRemoteHost();
    const taskId = await createTask({ kind: 'import-channels', hostId, types: ['BS'] });
    const summary = await runSetupTask(world.deps(), taskId);
    expect(summary.outcome).toBe('done');
    expect((await result(taskId))?.result).toMatchObject({
      kind: 'import-channels',
      added: { GR: 0, BS: 3, CS: 0 },
      existing: { GR: 0, BS: 0, CS: 0 },
    });

    const rows = await world.db.select().from(channels).orderBy(channels.sortOrder);
    // 既存の2局の並び（1、2）は変わらず、BSは3から受信側の順（リモコン番号）で付く。地デジとCSは入らない
    expect(rows.map((c) => [c.name, c.sortOrder])).toEqual([
      ['NHK総合１', 1],
      ['日テレ１', 2],
      ['NHKBS', 3],
      ['NHKBSプレミアム', 4],
      ['BS11', 5],
    ]);
    const nhk = rows[0];
    expect(nhk).toMatchObject({ channel: '24', timeshiftEnabled: true, ringDays: '3.0' });
    expect(rows.slice(2).every((c) => !c.timeshiftEnabled && c.type === 'BS')).toBe(true);
  });

  it('すでにある局は、名前も物理チャンネルも変えず、取り込み済みとして数える', async () => {
    await seedExisting();
    const hostId = await addRemoteHost();
    // 一覧のNHK総合１ は物理チャンネル27（既存は24）。別のマシンの一覧で既存の局を書き換えない
    const taskId = await createTask({ kind: 'import-channels', hostId, types: ['GR'] });
    expect((await runSetupTask(world.deps(), taskId)).outcome).toBe('done');
    expect((await result(taskId))?.result).toMatchObject({
      added: { GR: 1, BS: 0, CS: 0 },
      existing: { GR: 1, BS: 0, CS: 0 },
    });
    const rows = await world.db.select().from(channels).orderBy(channels.sortOrder);
    expect(rows.map((c) => [c.name, c.channel, c.sortOrder])).toEqual([
      ['NHK総合１', '24', 1],
      ['日テレ１', '25', 2],
      ['NHK教育１', '27', 3],
    ]);
  });

  it('予約・視聴用が0台でBの局が空でも、このマシンからの取り込み直しで、全録していない局は消えない', async () => {
    await seedExisting();
    const hostId = await addLocalTuners();
    await world.db.update(tuners).set({ role: 'timeshift' });
    // 全録のmirakcの一覧には、全録している局のみが載る
    mock.services = [gr(3273601024, 1024, 'NHK総合１', 1, '24')];
    const empty = new MockMirakc();
    const emptyUrl = await empty.start();
    try {
      const taskId = await createTask({ kind: 'import-channels', hostId, types: ['GR'] });
      const summary = await runSetupTask(
        world.deps({
          client: createMirakcClient({ baseUrl: mockBaseUrl }),
          clientB: createMirakcClient({ baseUrl: emptyUrl }),
          mirakcStateDir: stateDir,
        }),
        taskId,
      );
      expect(summary.outcome).toBe('done');
      const rows = await world.db.select().from(channels).orderBy(channels.sortOrder);
      expect(rows.map((c) => [c.name, c.timeshiftEnabled])).toEqual([
        ['NHK総合１', true],
        ['日テレ１', false],
      ]);
    } finally {
      await empty.stop();
    }
  });

  describe('予約・視聴の番組情報（mirakc B）', () => {
    it('Bの設定が変わるときのみ、メンテナンス時刻に反映する版を作る。全録（A）の版は作らない', async () => {
      await markSetupDone();
      await seedExisting();
      await addLocalTuners('any');
      const hostId = await addRemoteHost();
      const taskId = await createTask({ kind: 'import-channels', hostId, types: ['BS', 'CS'] });
      const now = new Date('2026-11-08T05:00:00Z');
      expect((await runSetupTask(world.deps({ now: () => now }), taskId)).outcome).toBe('done');

      const revisions = await world.db.select().from(configRevisions);
      expect(revisions).toHaveLength(1);
      const [revision] = revisions;
      expect(revision).toMatchObject({
        target: 'mirakc_b',
        status: 'pending',
        applyMode: 'maintenance',
      });
      expect(revision?.yaml).toContain('BS15_0');
      expect(revision?.yaml).toContain('CS2');

      // 既定のメンテナンス時刻（日本時間4:00）は2026-11-08T19:00Z
      const scheduledAt = revision?.scheduledAt;
      expect(scheduledAt?.toISOString()).toBe('2026-11-08T19:00:00.000Z');
      expect((await result(taskId))?.result).toMatchObject({
        reserve: { status: 'scheduled', scheduledAt: '2026-11-08T19:00:00.000Z' },
      });
      const job = await world.queues.mirakcConfig.getJob(jobIds.mirakcConfig(revision?.id ?? 0));
      expect(job?.data).toEqual({ revisionId: revision?.id });
    });

    it('予約・視聴用のチューナーが受けられない放送のみを取り込むときは、版を作らない', async () => {
      await markSetupDone();
      await seedExisting();
      await addLocalTuners('gr');
      const hostId = await addRemoteHost();
      const taskId = await createTask({ kind: 'import-channels', hostId, types: ['BS'] });
      expect((await runSetupTask(world.deps(), taskId)).outcome).toBe('done');
      expect(await world.db.select().from(configRevisions)).toHaveLength(0);
      expect((await result(taskId))?.result).toMatchObject({
        reserve: { status: 'unchanged', scheduledAt: null },
      });
    });

    it('初期設定の途中は、版を作らない（「全録を始める」の反映が作る）', async () => {
      await seedExisting();
      await addLocalTuners('any');
      const hostId = await addRemoteHost();
      const taskId = await createTask({ kind: 'import-channels', hostId, types: ['BS'] });
      expect((await runSetupTask(world.deps(), taskId)).outcome).toBe('done');
      expect(await world.db.select().from(configRevisions)).toHaveLength(0);
    });

    it('新しい局がなければ（すべて取り込み済み）、版を作らない', async () => {
      await markSetupDone();
      await seedExisting();
      await addLocalTuners('any');
      const hostId = await addRemoteHost();
      const first = await createTask({ kind: 'import-channels', hostId, types: ['BS'] });
      await runSetupTask(world.deps(), first);
      await world.db.delete(configRevisions);
      const second = await createTask({ kind: 'import-channels', hostId, types: ['BS'] });
      await runSetupTask(world.deps(), second);
      expect(await world.db.select().from(configRevisions)).toHaveLength(0);
      expect((await result(second))?.result).toMatchObject({
        added: { GR: 0, BS: 0, CS: 0 },
        existing: { GR: 0, BS: 3, CS: 0 },
        reserve: { status: 'unchanged' },
      });
    });
  });
});

describe('importServices（管理コマンドと初期設定の検出も使う）の並び順', () => {
  it('空の表には、受信側の順（リモコン番号、同じならID）で1から振る', async () => {
    await importServices(world.db, remoteServices);
    const rows = await world.db.select().from(channels).orderBy(channels.sortOrder);
    expect(rows.map((c) => [c.name, c.sortOrder])).toEqual([
      ['NHKBS', 1],
      ['NHK総合１', 2],
      ['NHK教育１', 3],
      ['NHKBSプレミアム', 4],
      ['BS11', 5],
      ['ディスカバリー', 6],
    ]);
  });

  it('取り込み直しても、すでにある局の並びは変わらず、新しい局は後ろに付く。名前と物理チャンネルは一覧に合わせる（既定）', async () => {
    await seedExisting();
    const imported = await importServices(world.db, remoteServices, null);
    expect(imported.filter((c) => c.isNew).map((c) => c.name)).toEqual([
      'NHKBS',
      'NHK教育１',
      'NHKBSプレミアム',
      'BS11',
      'ディスカバリー',
    ]);
    const rows = await world.db.select().from(channels).orderBy(channels.sortOrder);
    expect(rows.map((c) => [c.name, c.sortOrder])).toEqual([
      ['NHK総合１', 1],
      ['日テレ１', 2],
      ['NHKBS', 3],
      ['NHK教育１', 4],
      ['NHKBSプレミアム', 5],
      ['BS11', 6],
      ['ディスカバリー', 7],
    ]);
    // 既定は一覧に合わせて物理チャンネルを更新する。全録の設定は変えない
    expect(rows[0]).toMatchObject({ channel: '27', timeshiftEnabled: true, ringDays: '3.0' });
  });
});
