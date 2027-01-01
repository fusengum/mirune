import { chmod, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  channels,
  programs,
  reservations,
  setupTasks,
  storages,
  tunerHosts,
  tuners,
} from '@mirune/shared/db';
import type { SetupTaskParams } from '@mirune/shared/domain';
import { createMirakcClient } from '@mirune/shared/mirakc';
import { MockMirakc } from '../../testing/mock-mirakc';
import { type World, startWorld } from '../../testing/world';
import {
  BUSY_TUNERS_TXT,
  CHANNELS_JSON,
  NO_TUNERS_TXT,
  TUNERS_TXT,
  fakeIsdb,
} from '../../testing/fake-isdb';
import { pollSerially, writeAtomically } from '../../testing/serial-poll';
import { runSetupTask } from './setup';

/*
 * 初期設定の作業（coordinator）：チャンネルの検出は一時的な設定をnext/ に置いてreloadを出し、
 * mirakcのscan-services（ここではモック）が回り終わるのを待って局を取り込む。entrypointの代わりにテストが
 * reloadを見てapply-resultを書く。保存先の確認は実際にディレクトリを作って測る。
 */

let world: World;
let mock: MockMirakc;
let mockBaseUrl: string;
let stateDir: string;

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

const services = [
  {
    id: 3273601024,
    networkId: 32736,
    serviceId: 1024,
    type: 1,
    name: 'NHK総合１',
    remoteControlKeyId: 1,
    channel: { type: 'GR', channel: '27' },
  },
  {
    id: 3273801040,
    networkId: 32738,
    serviceId: 1040,
    type: 1,
    name: '日テレ１',
    remoteControlKeyId: 4,
    channel: { type: 'GR', channel: '25' },
  },
  // 種類1でないもの（データ放送）は取り込まない
  {
    id: 3273801400,
    networkId: 32738,
    serviceId: 1400,
    type: 192,
    name: 'データ',
    channel: { type: 'GR', channel: '25' },
  },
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

async function addLocalTuner(role: 'timeshift' | 'reserve' | 'unused' = 'timeshift') {
  const [host] = await world.db
    .insert(tunerHosts)
    .values({ name: 'local', kind: 'local' })
    .onConflictDoUpdate({ target: tunerHosts.name, set: { kind: 'local' } })
    .returning();
  if (host === undefined) throw new Error('host');
  await world.db
    .insert(tuners)
    .values({
      hostId: host.id,
      name: 't1',
      band: 'gr',
      role,
      command: 'recdvb --dev 1 {{{channel}}} {{{duration}}} -',
    })
    .onConflictDoNothing();
  return host.id;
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
  await world.db.delete(reservations);
  await world.db.delete(channels);
  await world.db.delete(tuners);
  await world.db.delete(tunerHosts);
  mock.reset();
  stateDir = await mkdtemp(join(tmpdir(), 'mirune-setup-'));
});

afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

const fastOptions = {
  pollMs: 30,
  scanTimeoutMs: 10_000,
  listTimeoutMs: 5_000,
  pickupTimeoutMs: 1_000,
};

const deps = () =>
  world.deps({ client: createMirakcClient({ baseUrl: mockBaseUrl }), mirakcStateDir: stateDir });

/** 全録の局がない環境で、検出を頼んで結果を読む */
async function runScan(
  params: { includeBsCs?: boolean; reuse?: boolean },
  options: Parameters<typeof runSetupTask>[2] = fastOptions,
) {
  const taskId = await createTask({
    kind: 'scan-channels',
    includeBsCs: params.includeBsCs ?? false,
    reuse: params.reuse ?? false,
  });
  const summary = await runSetupTask(deps(), taskId, options);
  const [task] = await world.db.select().from(setupTasks).where(eq(setupTasks.id, taskId));
  return { summary, task };
}

describe('チャンネルの検出（scan-channels）', () => {
  it('このマシンはISDBScannerでスキャンして地デジの局を取り込む。BS・CSは結果に残して取り込まない', async () => {
    await addLocalTuner();
    const fake = fakeIsdb(stateDir);
    try {
      const { summary, task } = await runScan({});
      expect(summary.outcome).toBe('done');
      expect(fake.requests).toEqual(['list', 'scan']);
      expect(task?.result).toMatchObject({
        kind: 'scan-channels',
        found: { GR: 3, BS: 0, CS: 0 },
        importedCount: 3,
        lastScan: { counts: { GR: 3, BS: 2, CS: 1 }, by: 'web' },
      });
      expect((task?.progress as { phase: string }).phase).toBe('importing');
    } finally {
      fake.stop();
    }
    const rows = await world.db.select().from(channels);
    expect(rows.map((c) => c.name).sort()).toEqual(['NHK総合１', 'NHK総合２', '日テレ１']);
    expect(rows.find((c) => c.name === 'NHK総合１')).toMatchObject({
      type: 'GR',
      channel: '27',
      mirakcServiceId: 3273601024,
      remoteControlKeyId: 1,
    });
    expect(rows.every((c) => !c.timeshiftEnabled)).toBe(true);
  });

  it('「BS・CSの局も使う」を選ぶとBS・CSも取り込む。局の表の書き方は今のまま（BS15_0、CS2）', async () => {
    await addLocalTuner();
    const fake = fakeIsdb(stateDir);
    try {
      const { task } = await runScan({ includeBsCs: true });
      expect(task?.result).toMatchObject({ found: { GR: 3, BS: 2, CS: 1 }, importedCount: 6 });
    } finally {
      fake.stop();
    }
    const rows = await world.db.select().from(channels);
    expect(
      rows
        .filter((c) => c.type !== 'GR')
        .map((c) => `${c.type}${c.channel}`)
        .sort(),
    ).toEqual(['BSBS15_0', 'BSBS15_0', 'CSCS2']);
  });

  it('あとから選んだときは、調べ直さず前の結果から取り込む（reuse）', async () => {
    await addLocalTuner();
    const fake = fakeIsdb(stateDir);
    try {
      await runScan({});
      fake.requests.length = 0;
      const { summary, task } = await runScan({ includeBsCs: true, reuse: true });
      expect(summary.outcome).toBe('done');
      expect(fake.requests).toEqual([]);
      expect(task?.result).toMatchObject({ found: { GR: 3, BS: 2, CS: 1 } });
    } finally {
      fake.stop();
    }
  });

  it('前の結果がなければreuseは失敗にする（種類no_previous_result）', async () => {
    await addLocalTuner();
    const { summary, task } = await runScan({ reuse: true });
    expect(summary.outcome).toBe('failed');
    expect(task?.result).toEqual({ kind: 'failed', reason: 'no_previous_result' });
  });

  it('全録している局があれば、要求を置かずに失敗にする（種類timeshift。録画を止めない）', async () => {
    await addLocalTuner();
    const [ring] = await world.db.select().from(storages).where(eq(storages.kind, 'ring'));
    await world.db.insert(channels).values({
      networkId: 32738,
      serviceId: 1040,
      mirakcServiceId: 3273801040,
      name: '日テレ１',
      type: 'GR',
      channel: '25',
      transportGroup: 'GR25',
      timeshiftEnabled: true,
      ringStorageId: ring?.id ?? null,
    });
    const fake = fakeIsdb(stateDir);
    try {
      const { summary, task } = await runScan({});
      expect(summary.outcome).toBe('failed');
      expect(summary.reason).toContain('全録');
      expect(task?.result).toEqual({ kind: 'failed', reason: 'timeshift' });
      expect(fake.requests).toEqual([]);
      expect(await exists(join(stateDir, 'isdb-scan'))).toBe(false);
    } finally {
      fake.stop();
    }
  });

  it('全録の録画が動いていれば（mirakcのrecorder）、同じく断る（種類recording）', async () => {
    await addLocalTuner();
    mock.addRecorder({
      name: 'ch_1',
      serviceId: 1040,
      networkId: 32738,
      mirakcServiceId: 3273801040,
      recording: true,
    });
    const fake = fakeIsdb(stateDir);
    try {
      const { task } = await runScan({});
      expect(task?.result).toEqual({ kind: 'failed', reason: 'recording' });
      expect(fake.requests).toEqual([]);
    } finally {
      fake.stop();
    }
  });

  it('予約録画が動いている、または15分以内に始まるときは断る（種類reservation）。先なら断らない', async () => {
    await addLocalTuner();
    const [channel] = await world.db
      .insert(channels)
      .values({
        networkId: 32738,
        serviceId: 1040,
        mirakcServiceId: 3273801040,
        name: '日テレ１',
        type: 'GR',
        channel: '25',
        transportGroup: 'GR25',
      })
      .returning();
    if (channel === undefined) throw new Error('channel');
    const reserve = async (seq: number, status: 'scheduled' | 'recording', startMin: number) => {
      const id = 3273801040_00000 + seq;
      const start = new Date(Date.now() + startMin * 60_000);
      const end = new Date(start.getTime() + 30 * 60_000);
      await world.db
        .insert(programs)
        .overridingSystemValue()
        .values({
          id,
          mirakcProgramId: id,
          channelId: channel.id,
          eventId: seq,
          startAt: start,
          endAt: end,
          durationMs: 30 * 60_000,
          name: `番組${seq}`,
        });
      await world.db.insert(reservations).values({
        programId: id,
        channelId: channel.id,
        mode: 'tuner',
        backend: 'mirakc',
        status,
        startAt: start,
        endAt: end,
      });
    };
    const fake = fakeIsdb(stateDir);
    try {
      await reserve(1, 'scheduled', 60);
      expect((await runScan({})).summary.outcome).toBe('done');
      await reserve(2, 'scheduled', 10);
      expect((await runScan({})).task?.result).toEqual({ kind: 'failed', reason: 'reservation' });
      await world.db.delete(reservations);
      await reserve(3, 'recording', -10);
      expect((await runScan({})).task?.result).toEqual({ kind: 'failed', reason: 'reservation' });
    } finally {
      fake.stop();
    }
  });

  it('チューナーがすべて使用中なら断る（種類tuners_busy）。1本でも空いていればスキャンする', async () => {
    await addLocalTuner();
    const busy = fakeIsdb(stateDir, { tuners: BUSY_TUNERS_TXT });
    try {
      const { task } = await runScan({});
      expect(task?.result).toEqual({ kind: 'failed', reason: 'tuners_busy' });
      expect(busy.requests).toEqual(['list']);
    } finally {
      busy.stop();
    }
    const some = fakeIsdb(stateDir, { tuners: TUNERS_TXT.replace(') \n', ') (Busy)\n') });
    try {
      expect((await runScan({})).summary.outcome).toBe('done');
    } finally {
      some.stop();
    }
  });

  it('チューナーが見つからなければ断る（種類no_tuner）', async () => {
    await addLocalTuner();
    const fake = fakeIsdb(stateDir, { tuners: NO_TUNERS_TXT });
    try {
      expect((await runScan({})).task?.result).toEqual({ kind: 'failed', reason: 'no_tuner' });
    } finally {
      fake.stop();
    }
  });

  it('取り込む放送の局が1つもなければ失敗にする（種類no_channels）', async () => {
    await addLocalTuner();
    const fake = fakeIsdb(stateDir, {
      channels: { Terrestrial: [], BS: CHANNELS_JSON.BS, CS: [] },
    });
    try {
      // 地デジのみ取り込む指定で、結果にはBSの局しかない
      const { summary, task } = await runScan({});
      expect(summary.outcome).toBe('failed');
      expect(summary.reason).toContain('受信できた局がなかった');
      expect(task?.result).toEqual({ kind: 'failed', reason: 'no_channels' });
    } finally {
      fake.stop();
    }
  });

  it('検出を終えられなければ失敗にする（種類scan_failed）', async () => {
    await addLocalTuner();
    const fake = fakeIsdb(stateDir, { scan: 'fail' });
    try {
      const { summary, task } = await runScan({});
      expect(summary.outcome).toBe('failed');
      expect(task?.result).toEqual({ kind: 'failed', reason: 'scan_failed' });
    } finally {
      fake.stop();
    }
  });

  it('時間内に終わらなければ失敗にする（種類timeout）', async () => {
    await addLocalTuner();
    const fake = fakeIsdb(stateDir, { scan: 'hang' });
    try {
      const { task } = await runScan({}, { ...fastOptions, scanTimeoutMs: 400 });
      expect(task?.result).toEqual({ kind: 'failed', reason: 'timeout' });
      expect(await exists(join(stateDir, 'isdb-scan'))).toBe(false);
    } finally {
      fake.stop();
    }
  });

  it('録画の仕組みが応答しなければ失敗にする（種類unverifiable。要求は取り下げる）', async () => {
    await addLocalTuner();
    const { summary, task } = await runScan({}, { ...fastOptions, pickupTimeoutMs: 300 });
    expect(summary.outcome).toBe('failed');
    expect(summary.reason).toContain('応答しない');
    expect(task?.result).toEqual({ kind: 'failed', reason: 'unverifiable' });
    expect(await exists(join(stateDir, 'isdb-scan'))).toBe(false);
  });

  it('ネットワーク越しのマシンは、相手の局の一覧を読んで取り込む（このマシンのチューナーがなくてもよい）', async () => {
    await world.db
      .insert(tunerHosts)
      .values({ name: 'tuner-pc', kind: 'mirakc', baseUrl: mockBaseUrl });
    mock.services = services;
    const { summary, task } = await runScan({});
    expect(summary.outcome).toBe('done');
    expect(task?.result).toMatchObject({
      found: { GR: 2, BS: 0, CS: 0 },
      lastScan: null,
    });
  });

  it('ネットワーク越しのマシンの一覧を読めなければ失敗にする（種類remote_read）', async () => {
    await world.db
      .insert(tunerHosts)
      .values({ name: 'gone', kind: 'mirakc', baseUrl: 'http://127.0.0.1:1' });
    const { task } = await runScan({});
    expect(task?.result).toEqual({ kind: 'failed', reason: 'remote_read' });
  });

  it('queuedでない行は飛ばす', async () => {
    const taskId = await createTask({ kind: 'scan-channels', includeBsCs: false, reuse: false });
    await world.db.update(setupTasks).set({ status: 'done' }).where(eq(setupTasks.id, taskId));
    const summary = await runSetupTask(world.deps(), taskId, fastOptions);
    expect(summary).toEqual({ taskId, outcome: 'skipped', reason: 'done' });
    expect(await runSetupTask(world.deps(), 999_999, fastOptions)).toMatchObject({
      outcome: 'skipped',
    });
  });

  it('更新の作業（update-*）はguardが実行するので、積まれても触れない（docs/design/release-update.md §7.1）', async () => {
    for (const kind of ['update-plan', 'update-apply', 'update-rollback'] as const) {
      const [row] = await world.db
        .insert(setupTasks)
        .values({ kind, params: { version: '0.12.0', includeRecording: true, waitConvert: true } })
        .returning({ id: setupTasks.id });
      const summary = await runSetupTask(world.deps(), row!.id, fastOptions);
      expect(summary).toEqual({ taskId: row!.id, outcome: 'skipped', reason: 'guard' });
      const [after] = await world.db.select().from(setupTasks).where(eq(setupTasks.id, row!.id));
      expect(after?.status).toBe('queued');
    }
  });
});

describe('チューナーの検出（detect-tuners）', () => {
  it('ネットワーク越しのマシンの /api/tuners を読んで、受信できる放送を決める', async () => {
    const [host] = await world.db
      .insert(tunerHosts)
      .values({ name: 'tuner-pc', kind: 'mirakurun', baseUrl: mockBaseUrl })
      .returning();
    if (host === undefined) throw new Error('host');
    mock.tuners = [
      { index: 0, name: 'PT3-S1', types: ['BS', 'CS'] },
      { index: 1, name: 'PT3-T1', types: ['GR'], users: [{ id: 'edcb', priority: 0 }] },
      { index: 2, name: 'MLT', types: ['GR', 'BS', 'CS'] },
      { index: 3, name: 'OFF', types: ['GR'], isAvailable: false },
    ];
    // Mirakurunのふるまい：/api/config/tuners が読めて、decoderがある
    mock.tunerConfigs = [{ name: 'PT3-T1', types: ['GR'], decoder: 'arib-b25-stream-test' }];
    const taskId = await createTask({ kind: 'detect-tuners', hostId: host.id });
    // 復号する場所の自動の判定（放送を数秒受ける）は差し替える。判定の結果はマシンの行にも書く
    const probed: { url: string; priority: number | undefined }[] = [];
    const summary = await runSetupTask(
      {
        ...world.deps(),
        probeStreamDecode: (url, options) => {
          probed.push({ url, priority: options?.priority });
          return Promise.resolve({ result: 'upstream', channel: 'GR 27' });
        },
      },
      taskId,
    );
    expect(summary.outcome).toBe('done');
    expect(probed).toEqual([{ url: mockBaseUrl, priority: 0 }]);
    const [task] = await world.db.select().from(setupTasks).where(eq(setupTasks.id, taskId));
    expect(task?.result).toEqual({
      kind: 'detect-tuners',
      tuners: [
        { index: 0, name: 'PT3-S1', types: ['BS', 'CS'], band: 'bs_cs' },
        { index: 1, name: 'PT3-T1', types: ['GR'], band: 'gr' },
        { index: 2, name: 'MLT', types: ['GR', 'BS', 'CS'], band: 'any' },
      ],
      software: 'mirakurun',
      version: '3.4.92',
      decode: 'upstream',
      decodeProbe: {
        result: 'upstream',
        channel: 'GR 27',
        checkedAt: expect.any(String) as string,
      },
      skipped: [{ index: 3, name: 'OFF', reason: 'disabled' }],
      busy: [{ index: 1, name: 'PT3-T1', users: [{ id: 'edcb', priority: 0 }] }],
    });
    const [after] = await world.db.select().from(tunerHosts).where(eq(tunerHosts.id, host.id));
    expect(after?.decodeDetected).toBe('upstream');
    expect(after?.decodeCheckedAt).not.toBeNull();
  });

  it('復号する場所を判定できなければ、前の判定の結果を残す', async () => {
    const [host] = await world.db
      .insert(tunerHosts)
      .values({
        name: 'tuner-pc-kept',
        kind: 'mirakurun',
        baseUrl: mockBaseUrl,
        decodeDetected: 'upstream',
      })
      .returning();
    if (host === undefined) throw new Error('host');
    mock.tuners = [{ index: 0, name: 'MLT', types: ['GR', 'BS', 'CS'] }];
    const taskId = await createTask({ kind: 'detect-tuners', hostId: host.id });
    const summary = await runSetupTask(
      {
        ...world.deps(),
        probeStreamDecode: () => Promise.resolve({ result: 'unknown', channel: null }),
      },
      taskId,
    );
    expect(summary.outcome).toBe('done');
    const [task] = await world.db.select().from(setupTasks).where(eq(setupTasks.id, taskId));
    expect(task?.result).toMatchObject({
      tuners: [{ index: 0, name: 'MLT', band: 'any' }],
      decodeProbe: { result: 'unknown', channel: null },
    });
    const [after] = await world.db.select().from(tunerHosts).where(eq(tunerHosts.id, host.id));
    expect(after?.decodeDetected).toBe('upstream');
  });

  it('このマシンのチューナーで全録している電波を、復号する場所の判定で先に試す', async () => {
    const [host] = await world.db
      .insert(tunerHosts)
      .values({ name: 'tuner-pc-timeshift', kind: 'mirakurun', baseUrl: mockBaseUrl })
      .returning();
    if (host === undefined) throw new Error('host');
    await world.db
      .insert(tuners)
      .values({ hostId: host.id, name: 't1', band: 'gr', role: 'timeshift', remoteIndex: 0 });
    mock.tuners = [{ index: 0, name: 'PT3-T1', types: ['GR'], users: [{ id: 'm', priority: 0 }] }];
    // このファイルのほかの試験が局を消すので、全録する局を足す
    await world.db.insert(channels).values({
      networkId: 32391,
      serviceId: 23608,
      mirakcServiceId: 32391 * 100000 + 23608,
      name: 'テスト局',
      type: 'GR',
      channel: '27',
      transportGroup: 'GR27',
      timeshiftEnabled: true,
    });
    const taskId = await createTask({ kind: 'detect-tuners', hostId: host.id });
    let preferred: readonly { type: string; channel: string }[] | undefined;
    await runSetupTask(
      {
        ...world.deps(),
        probeStreamDecode: (_url, options) => {
          preferred = options?.preferChannels;
          return Promise.resolve({ result: 'upstream', channel: 'GR 27' });
        },
      },
      taskId,
    );
    expect(preferred).toEqual([{ type: 'GR', channel: '27' }]);
    await world.db.delete(tuners).where(eq(tuners.hostId, host.id));
    await world.db.delete(channels).where(eq(channels.transportGroup, 'GR27'));
  });

  it('mirakcのふるまい（/api/config/tuners がない）では、ソフトと復号の場所は読めたものだけになる', async () => {
    const [host] = await world.db
      .insert(tunerHosts)
      .values({ name: 'tuner-pc-mirakc', kind: 'mirakc', baseUrl: mockBaseUrl })
      .returning();
    if (host === undefined) throw new Error('host');
    mock.tuners = [{ index: 0, name: 'PT3-T1', types: ['GR'] }];
    const taskId = await createTask({ kind: 'detect-tuners', hostId: host.id });
    expect((await runSetupTask(world.deps(), taskId)).outcome).toBe('done');
    const [task] = await world.db.select().from(setupTasks).where(eq(setupTasks.id, taskId));
    // モックはmirakcの /api/config も持たないのでunknown
    expect(task?.result).toMatchObject({ software: 'unknown', decode: 'unknown', busy: [] });
  });

  it('このマシンは、ISDBScannerの一覧からチューナーを読む（機種名、デバイス、使用中か）', async () => {
    const hostId = await addLocalTuner();
    const fake = fakeIsdb(stateDir, {
      tuners: TUNERS_TXT.replace('adapter3/frontend0) ', 'adapter3/frontend0) (Busy)'),
    });
    try {
      const taskId = await createTask({ kind: 'detect-tuners', hostId });
      const summary = await runSetupTask(deps(), taskId, fastOptions);
      expect(summary.outcome).toBe('done');
      const [task] = await world.db.select().from(setupTasks).where(eq(setupTasks.id, taskId));
      expect(task?.result).toEqual({
        kind: 'detect-tuners',
        tuners: [
          {
            index: 0,
            name: 'Earthsoft PT3 (Terrestrial)',
            types: ['GR'],
            band: 'gr',
            device: '/dev/dvb/adapter1/frontend0',
            busy: false,
            driver: 'dvb',
          },
          {
            index: 1,
            name: 'Earthsoft PT3 (Terrestrial)',
            types: ['GR'],
            band: 'gr',
            device: '/dev/dvb/adapter3/frontend0',
            busy: true,
            driver: 'dvb',
          },
          {
            index: 2,
            name: 'Earthsoft PT3 (Satellite)',
            types: ['BS', 'CS'],
            band: 'bs_cs',
            device: '/dev/dvb/adapter0/frontend0',
            busy: false,
            driver: 'dvb',
          },
        ],
      });
      expect(fake.requests).toEqual(['list']);
    } finally {
      fake.stop();
    }
  });

  it('このマシンで1本も見つからなければ、failureはnot_found。出力が読めなければunverifiable', async () => {
    const hostId = await addLocalTuner();
    const none = fakeIsdb(stateDir, { tuners: NO_TUNERS_TXT });
    try {
      const taskId = await createTask({ kind: 'detect-tuners', hostId });
      await runSetupTask(deps(), taskId, fastOptions);
      const [task] = await world.db.select().from(setupTasks).where(eq(setupTasks.id, taskId));
      expect(task?.status).toBe('done');
      expect(task?.result).toEqual({ kind: 'detect-tuners', tuners: [], failure: 'not_found' });
    } finally {
      none.stop();
    }
    const broken = fakeIsdb(stateDir, { list: 'failed' });
    try {
      const taskId = await createTask({ kind: 'detect-tuners', hostId });
      await runSetupTask(deps(), taskId, fastOptions);
      const [task] = await world.db.select().from(setupTasks).where(eq(setupTasks.id, taskId));
      expect(task?.result).toEqual({
        kind: 'detect-tuners',
        tuners: [],
        failure: 'unverifiable',
      });
    } finally {
      broken.stop();
    }
  });

  it('このマシンの録画の仕組みが応答しなければ、failureはunverifiable', async () => {
    const hostId = await addLocalTuner();
    const taskId = await createTask({ kind: 'detect-tuners', hostId });
    await runSetupTask(deps(), taskId, { ...fastOptions, pickupTimeoutMs: 300 });
    const [task] = await world.db.select().from(setupTasks).where(eq(setupTasks.id, taskId));
    expect(task?.result).toEqual({ kind: 'detect-tuners', tuners: [], failure: 'unverifiable' });
  });

  it('つながらなければ失敗にする', async () => {
    const [host] = await world.db
      .insert(tunerHosts)
      .values({ name: 'gone', kind: 'mirakc', baseUrl: 'http://127.0.0.1:1' })
      .returning();
    if (host === undefined) throw new Error('host');
    const taskId = await createTask({ kind: 'detect-tuners', hostId: host.id });
    const summary = await runSetupTask(world.deps(), taskId);
    expect(summary.outcome).toBe('failed');
    expect(summary.reason).toContain('接続できなかった');
  });
});

describe('カードリーダーの確認（check-card-reader）', () => {
  it('状態ディレクトリに要求を置き、同じidの結果を作業の結果に写す。カードを識別できる値は入らない', async () => {
    const taskId = await createTask({ kind: 'check-card-reader' });
    // 作り物のentrypoint：要求のidを読んで、結果を置く（本物と同じく1つずつ受ける）
    const stop = pollSerially(20, async () => {
      const request = await readFile(join(stateDir, 'check-card-reader'), 'utf8').catch(() => null);
      if (request === null) return;
      await rm(join(stateDir, 'check-card-reader'), { force: true });
      const id = /^id=(.+)$/m.exec(request)?.[1] ?? '';
      await writeAtomically(
        join(stateDir, 'card-reader.result'),
        `id=${id}\nat=1\ntool=1\nconfigured=1\nreaders=1\nreader=Fake Reader\ncard=absent\n`,
      );
    });
    try {
      const summary = await runSetupTask(world.deps({ mirakcStateDir: stateDir }), taskId, {
        cardReaderPollMs: 20,
        cardReaderTimeoutMs: 5000,
      });
      expect(summary.outcome).toBe('done');
    } finally {
      stop();
    }
    const [task] = await world.db.select().from(setupTasks).where(eq(setupTasks.id, taskId));
    expect(task?.result).toEqual({
      kind: 'check-card-reader',
      configured: true,
      readerCount: 1,
      readerNames: ['Fake Reader'],
      card: 'absent',
    });
  });

  it('全録の仕組みが応答しなければ失敗にする', async () => {
    const taskId = await createTask({ kind: 'check-card-reader' });
    const summary = await runSetupTask(world.deps({ mirakcStateDir: stateDir }), taskId, {
      cardReaderPollMs: 10,
      cardReaderTimeoutMs: 100,
    });
    expect(summary.outcome).toBe('failed');
    expect(summary.reason).toContain('応答しない');
  });
});

describe('保存先の確認（probe-storage）', () => {
  it('ルートの下なら作って容量を測る', async () => {
    const path = join(world.ringRoot, 'new-disk', 'main');
    const taskId = await createTask({ kind: 'probe-storage', storageKind: 'ring', path });
    const summary = await runSetupTask(world.deps(), taskId);
    expect(summary.outcome).toBe('done');
    expect(await exists(path)).toBe(true);
    const [task] = await world.db.select().from(setupTasks).where(eq(setupTasks.id, taskId));
    const result = task?.result as {
      kind: string;
      totalBytes: number;
      freeBytes: number;
      writable: boolean;
    };
    expect(result.kind).toBe('probe-storage');
    expect(result.totalBytes).toBeGreaterThan(0);
    expect(result.freeBytes).toBeGreaterThan(0);
    expect(result.writable).toBe(true);
    // 確認のためのファイルは残さない
    expect(await exists(join(path, `.mirune-probe-${process.pid}`))).toBe(false);
  });

  // rootで流すと権限で拒まれないので、一般のユーザーのときだけ確かめる
  it.skipIf(process.getuid?.() === 0)(
    '権限がなくて作れないときは、失敗にせず「書き込めない」と理由（permission）を返す',
    async () => {
      // ディスクのマウント先をそのまま置き場にして、持ち主がrootのまま（動作ユーザーが書き込めない）
      const mount = join(world.ringRoot, 'root-owned');
      await mkdir(mount, { recursive: true });
      await chmod(mount, 0o555);
      try {
        const path = join(mount, 'main');
        const taskId = await createTask({ kind: 'probe-storage', storageKind: 'ring', path });
        const summary = await runSetupTask(world.deps(), taskId);
        expect(summary.outcome).toBe('done');
        const [task] = await world.db.select().from(setupTasks).where(eq(setupTasks.id, taskId));
        expect(task?.result).toMatchObject({
          kind: 'probe-storage',
          writable: false,
          notWritableReason: 'permission',
        });
        expect(await exists(path)).toBe(false);
      } finally {
        await chmod(mount, 0o755);
      }
    },
  );

  it('画面から追加したディスク（mountExpected）は、作らず、別のファイルシステムに見えなければdisk_not_visible', async () => {
    for (const path of [join(world.ringRoot, 'disk7'), join(world.ringRoot, 'same-fs')]) {
      if (path.endsWith('same-fs')) await mkdir(path, { recursive: true });
      const taskId = await createTask({
        kind: 'probe-storage',
        storageKind: 'ring',
        path,
        mountExpected: true,
      });
      const summary = await runSetupTask(world.deps(), taskId);
      expect(summary.outcome, path).toBe('failed');
      const [task] = await world.db.select().from(setupTasks).where(eq(setupTasks.id, taskId));
      expect(task?.result, path).toEqual({ kind: 'failed', reason: 'disk_not_visible' });
    }
    expect(await exists(join(world.ringRoot, 'disk7'))).toBe(false);
  });

  it('ルートの外は拒む（変換済みの保存先のルートに全録の録画先は作らない）', async () => {
    await mkdir(join(world.outsideRoot, 'x'), { recursive: true });
    for (const [kind, path] of [
      ['ring', join(world.outsideRoot, 'x')],
      ['ring', join(world.archiveRoot, 'y')],
      ['archive', `${world.archiveRoot}/../escape`],
    ] as const) {
      const taskId = await createTask({ kind: 'probe-storage', storageKind: kind, path });
      const summary = await runSetupTask(world.deps(), taskId);
      expect(summary.outcome, path).toBe('failed');
      expect(summary.reason).toContain('の下でなければならない');
    }
    expect(await exists(join(world.archiveRoot, 'y'))).toBe(false);
  });
});
