import { fileURLToPath } from 'node:url';
import { Worker } from 'bullmq';
import { and, asc, eq, getTableColumns, sql } from 'drizzle-orm';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  encodeProfiles,
  jobs,
  keepOwners,
  keeps,
  notifications,
  programMedia,
  programs,
  qualityRules,
  recordingEvents,
  recordings,
  runMigrations,
  seed,
  storages,
  tunerHosts,
  tuners,
  users,
  workers,
} from '@mirune/shared/db';
import type { MirakcProgram, MirakcTimeshiftRecord } from '@mirune/shared/mirakc';
import {
  BULL_PREFIX,
  type MiruneQueues,
  convertJobOptions,
  createQueues,
  createRedisConnection,
  queueNames,
} from '@mirune/shared/queue';
import { MockMirakc } from '../../testing/mock-mirakc';
import { type Coordinator, type Timings, createCoordinator } from './coordinator';
import { type TestService, startTestPostgres, startTestRedis } from '@mirune/shared/testing';

/*
 * coordinatorの結合テスト：本物のPostgresとRedis（testcontainers）、モックのmirakc。
 * dockerが使える環境で動かす（pnpm test:integration）。
 */

const NETWORK_ID = 32738;
const SERVICE_ID = 1040;
const MIRAKC_SERVICE_ID = NETWORK_ID * 100000 + SERVICE_ID;
const RECORDER = `ch_${MIRAKC_SERVICE_ID}`;
const MIN = 60_000;

const migrationsFolder = fileURLToPath(
  new URL('../../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let redisContainer: TestService;
let database: ReturnType<typeof createDb>;
let db: Database;
let redisUrl: string;
let mirakcUrl: string;
const mock = new MockMirakc();
let coordinator: Coordinator | undefined;
let probe: MiruneQueues;
const probeRedis = () => createRedisConnection(redisUrl);

const programId = (eventId: number) => NETWORK_ID * 10 ** 10 + SERVICE_ID * 10 ** 5 + eventId;

function record(
  fields: Partial<MirakcTimeshiftRecord> & {
    id: number;
    eventId?: number;
    programStart: number;
    programDuration: number;
  },
): MirakcTimeshiftRecord {
  const { eventId = 10752, programStart, programDuration, ...rest } = fields;
  return {
    startTime: programStart + 1_000,
    duration: programDuration - 1_000,
    size: 5_651_972_404,
    recording: false,
    ...rest,
    program: {
      id: programId(eventId),
      eventId,
      serviceId: SERVICE_ID,
      networkId: NETWORK_ID,
      startAt: programStart,
      duration: programDuration,
      name: 'バズリズム０２',
    },
  };
}

const fastTimings: Partial<Timings> = {
  reconcileIntervalMs: 60 * MIN,
  epgIntervalMs: 60 * MIN,
  reconcileDebounceMs: 30,
  epgDebounceMs: 30,
  sseBackoffMinMs: 30,
  sseBackoffMaxMs: 100,
  lockTtlMs: 3_000,
};

async function startCoordinator(timings: Partial<Timings> = {}): Promise<Coordinator> {
  coordinator = createCoordinator({
    databaseUrl: pg.url,
    redisUrl,
    mirakcABaseUrl: mirakcUrl,
    workerName: 'test',
    log: pino({ level: 'silent' }),
    timings: { ...fastTimings, ...timings },
  });
  await coordinator.whenActive();
  return coordinator;
}

async function until<T>(
  check: () => Promise<T | false | undefined> | T | false | undefined,
  what: string,
): Promise<T> {
  const limit = Date.now() + 15_000;
  for (;;) {
    const value = await check();
    if (value !== false && value !== undefined) return value;
    if (Date.now() > limit) throw new Error(`待っても起きなかった：${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * webのsignalReconcileと同じ合図（全recorderの突き合わせ）を送り、その1回が終わるまで待つ。
 * 合図は同じIDだと、実行中の突き合わせがあるときに弾かれるので、毎回別のIDで送る（起動直後の突き合わせと重なっても効く）
 */
let reconcileSeq = 0;
async function reconcileNow(): Promise<void> {
  reconcileSeq += 1;
  const jobId = `reconcile-test-${reconcileSeq}`;
  await probe.reconcile.add('reconcile', { recorder: null }, { jobId });
  // 終わったジョブはすぐ消える設定（signalJobOptions）。消えるまで待つ
  await until(
    async () => ((await probe.reconcile.getJob(jobId)) === undefined ? true : undefined),
    '突き合わせの完了',
  );
}

const settle = (ms = 400) => new Promise((resolve) => setTimeout(resolve, ms));
const mediaOfKind = (kind: 'broadcast' | 'converted') =>
  db
    .select({ ...getTableColumns(programMedia), mirakcRecordId: recordings.mirakcRecordId })
    .from(programMedia)
    .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
    .where(eq(programMedia.kind, kind))
    .orderBy(asc(recordings.mirakcRecordId));
const broadcastRows = () => mediaOfKind('broadcast');
const convertedRows = () => mediaOfKind('converted');

beforeAll(async () => {
  [pg, redisContainer] = await Promise.all([startTestPostgres(), startTestRedis()]);
  redisUrl = redisContainer.url;
  database = createDb(pg.url, { max: 5 });
  db = database.db;
  await runMigrations(db, migrationsFolder);
  await seed(db);

  const [archive] = await db
    .insert(storages)
    .values([
      { name: 'ring', kind: 'ring', path: '/srv/mirune/ring/test' },
      { name: 'archive', kind: 'archive', path: '/srv/mirune/archive/test', totalBytes: 10 ** 12 },
    ])
    .returning();
  expect(archive).toBeDefined();
  await db.insert(channels).values({
    networkId: NETWORK_ID,
    serviceId: SERVICE_ID,
    mirakcServiceId: MIRAKC_SERVICE_ID,
    name: '日テレ１',
    type: 'GR',
    channel: '25',
    transportGroup: 'GR25',
    timeshiftEnabled: true,
  });
  mirakcUrl = await mock.start();
  probe = createQueues(probeRedis());
}, 240_000);

afterAll(async () => {
  await probe.close();
  await mock.stop();
  await database.close();
  await Promise.all([pg.stop(), redisContainer.stop()]);
}, 60_000);

beforeEach(async () => {
  mock.reset();
  mock.connections = 0;
  mock.addRecorder({
    name: RECORDER,
    serviceId: SERVICE_ID,
    networkId: NETWORK_ID,
    mirakcServiceId: MIRAKC_SERVICE_ID,
  });
  await db.execute(
    sql`truncate table jobs, channel_health, notifications, recording_events, keeps, series_rules, quality_rules, program_media, programs, series, users restart identity cascade`,
  );
  await db.update(storages).set({ usedBytes: 0 });
  const redis = probeRedis();
  await redis.flushdb();
  await redis.quit();
});

afterEach(async () => {
  await coordinator?.stop();
  coordinator = undefined;
});

describe('突き合わせ', () => {
  const now = () => Date.now();

  it('record-startedを合図に、終わった記録だけを変換に積む', async () => {
    const t0 = now() - 90 * MIN;
    await startCoordinator();
    await until(() => (mock.sseClients === 1 ? true : undefined), '/events の接続');

    mock.addRecorder({
      name: RECORDER,
      serviceId: SERVICE_ID,
      networkId: NETWORK_ID,
      mirakcServiceId: MIRAKC_SERVICE_ID,
      records: [
        record({ id: 1793983367, programStart: t0, programDuration: 60 * MIN }),
        record({
          id: 1793986140,
          eventId: 10753,
          programStart: t0 + 60 * MIN,
          programDuration: 60 * MIN,
          recording: true,
          size: 200_392_396,
          duration: 104_024,
        }),
      ],
    });
    mock.emit('timeshift.record-started', { recorder: RECORDER, recordId: 1793986140 });

    const converted = await until(async () => {
      const rows = await convertedRows();
      return rows.length > 0 ? rows : undefined;
    }, '変換の行');
    expect(converted).toHaveLength(1);
    expect(converted[0]).toMatchObject({
      status: 'queued',
      mirakcRecordId: 1793983367,
      quality: 'standard',
    });

    const broadcast = await broadcastRows();
    expect(broadcast.map((b) => [b.mirakcRecordId, b.status])).toEqual([
      [1793983367, 'available'],
      [1793986140, 'recording'],
    ]);
    expect(broadcast[0]?.estimatedOverwriteAt).not.toBeNull();
    // EPGの取り込み前でも、記録から番組の行ができている
    const program = await db
      .select()
      .from(programs)
      .where(eq(programs.mirakcProgramId, programId(10752)));
    expect(program[0]?.name).toBe('バズリズム０２');

    // 行を作ってからジョブを積むまでに少し間がある
    const job = await until(
      () => probe.convert.getJob(`convert-${converted[0]?.id}`),
      '変換のジョブ',
    );
    expect(job.data).toMatchObject({
      recorder: RECORDER,
      recordId: 1793983367,
      mirakcABaseUrl: mirakcUrl,
      expectedSizeBytes: 5_651_972_404,
      targetStorage: { path: '/srv/mirune/archive/test' },
      channelLabel: '日テレ１',
      profileSnapshot: { deinterlace: 'bwdif', qualityParams: { standard: { qvbr: 36 } } },
    });
    const history = await until(async () => {
      const rows = await db.select().from(jobs);
      return rows.length > 0 ? rows : undefined;
    }, 'jobsの行');
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ kind: 'convert', state: 'queued', queue: 'convert' });
  });

  it('同じ合図と定期の突き合わせを何度重ねても、記録ごとに1つ', async () => {
    const t0 = now() - 90 * MIN;
    mock.recorders
      .get(RECORDER)
      ?.records.push(record({ id: 1793983367, programStart: t0, programDuration: 60 * MIN }));
    await startCoordinator({ reconcileIntervalMs: 150 });
    await until(
      async () => ((await convertedRows()).length === 1 ? true : undefined),
      '最初の変換',
    );
    for (let i = 0; i < 3; i += 1) {
      mock.emit('timeshift.record-started', { recorder: RECORDER, recordId: 1793983367 });
      mock.emit('timeshift.started', { recorder: RECORDER });
    }
    await settle(800);
    expect(await broadcastRows()).toHaveLength(1);
    expect(await convertedRows()).toHaveLength(1);
    expect(await db.select().from(jobs)).toHaveLength(1);
    expect(await probe.convert.count()).toBe(1);
  });

  it('SSEが切れている間に終わった記録も、つなぎ直したときに拾う', async () => {
    await startCoordinator();
    await until(() => (mock.sseClients === 1 ? true : undefined), '/events の接続');

    // 起動直後の突き合わせと、つながったときの突き合わせ（どちらも合図）が終わってから、つなぎを切る。
    // 接続の記録はつながったときに書かれる。そのあとに送る突き合わせは、先に積まれた合図の後ろに並ぶ
    await until(
      async () =>
        (
          await db
            .select()
            .from(recordingEvents)
            .where(eq(recordingEvents.kind, 'events_connected'))
        ).length > 0
          ? true
          : undefined,
      '接続の記録',
    );
    await reconcileNow();
    mock.eventsDown = true;
    mock.dropConnections();
    // イベントは1つも届かないまま、記録だけが増える
    mock.recorders
      .get(RECORDER)
      ?.records.push(
        record({ id: 1793983367, programStart: now() - 90 * MIN, programDuration: 60 * MIN }),
      );
    await settle(300);
    expect(await convertedRows()).toHaveLength(0);

    mock.eventsDown = false;
    await until(() => (mock.connections >= 2 ? true : undefined), '再接続');
    await until(
      async () => ((await convertedRows()).length === 1 ? true : undefined),
      '拾った変換',
    );
  });

  it('SSEがなくても、定期の突き合わせで取りこぼしを拾う', async () => {
    mock.eventsDown = true;
    await startCoordinator({ reconcileIntervalMs: 200 });
    mock.recorders
      .get(RECORDER)
      ?.records.push(
        record({ id: 1793983367, programStart: now() - 90 * MIN, programDuration: 60 * MIN }),
      );
    await until(
      async () => ((await convertedRows()).length === 1 ? true : undefined),
      '定期の突き合わせ',
    );
  });

  it('再起動で1番組が2つの記録に分かれても、記録ごとに別の変換になる', async () => {
    const t0 = now() - 150 * MIN;
    const programDuration = 60 * MIN;
    mock.recorders.get(RECORDER)?.records.push(
      // 前半（途中でmirakcを止めた）と、再起動から後の後半
      record({
        id: 1793983367,
        programStart: t0,
        programDuration,
        duration: 20 * MIN,
        size: 2_000_000_000,
      }),
      record({
        id: 1793984600,
        programStart: t0,
        programDuration,
        startTime: t0 + 20 * MIN + 51_000,
        duration: programDuration - 20 * MIN - 51_000,
        size: 3_000_000_000,
      }),
    );
    await startCoordinator();
    await until(async () => ((await convertedRows()).length === 2 ? true : undefined), '2つの変換');

    const broadcast = await broadcastRows();
    expect(broadcast.map((b) => b.isPartial)).toEqual([true, true]);
    expect(new Set(broadcast.map((b) => b.programId)).size).toBe(1);

    const converted = await convertedRows();
    // 行を作ってからジョブを積むまでに少し間がある（読み込みが重いと、2つ目が遅れる）
    const payloads = await until(async () => {
      const jobs = await Promise.all(converted.map((c) => probe.convert.getJob(`convert-${c.id}`)));
      const found = jobs.flatMap((j) => (j === undefined ? [] : [j]));
      return found.length === jobs.length ? found : undefined;
    }, '2つの変換のジョブ');
    const relPaths = payloads.map((j) => j.data.targetRelPath);
    expect(new Set(relPaths).size).toBe(2);
    expect(payloads.map((j) => j.data.recordId).sort()).toEqual([1793983367, 1793984600]);
    expect(payloads.map((j) => j.data.expectedSizeBytes).sort()).toEqual([
      2_000_000_000, 3_000_000_000,
    ]);
  });

  it('記録がリングから消えたらoverwrittenにする', async () => {
    const recorder = mock.recorders.get(RECORDER);
    recorder?.records.push(
      record({ id: 1793983367, programStart: now() - 90 * MIN, programDuration: 60 * MIN }),
    );
    await startCoordinator();
    await until(
      async () => ((await broadcastRows()).length === 1 ? true : undefined),
      '記録の取り込み',
    );

    // リングには今の番組の記録だけが残っている（一覧が0件のときは、0件が続くまで上書きとみなさない）
    if (recorder !== undefined) {
      recorder.records = [
        record({
          id: 1793986140,
          eventId: 10753,
          programStart: now() - 10 * MIN,
          programDuration: 60 * MIN,
          recording: true,
        }),
      ];
    }
    mock.emit('timeshift.record-started', { recorder: RECORDER, recordId: 1793986140 });
    await until(
      async () => ((await broadcastRows())[0]?.status === 'overwritten' ? true : undefined),
      'overwritten',
    );
    // 変換の行は残る
    expect(await convertedRows()).toHaveLength(1);
  });

  it('上書きまで6時間を切った記録と保存済みの番組はconvert-urgentに積む', async () => {
    // リング2日の局で、録画の開始が44時間前 → 上書きまで4時間
    const old = now() - 44 * 3_600_000;
    mock.recorders.get(RECORDER)?.records.push(
      record({ id: 1793983367, programStart: old, programDuration: 60 * MIN }),
      record({
        id: 1793986140,
        eventId: 10753,
        programStart: now() - 90 * MIN,
        programDuration: 60 * MIN,
      }),
      record({
        id: 1793989999,
        eventId: 10754,
        programStart: now() - 180 * MIN,
        programDuration: 60 * MIN,
      }),
    );
    await db.insert(users).values({ login: 'a@example.com', displayName: 'A' });
    await db
      .insert(programs)
      .overridingSystemValue()
      .values({
        id: programId(10754),
        mirakcProgramId: programId(10754),
        channelId: (await db.select().from(channels))[0]?.id ?? 0,
        eventId: 10754,
        startAt: new Date(now() - 180 * MIN),
        endAt: new Date(now() - 120 * MIN),
        durationMs: 60 * MIN,
        name: '保存した番組',
      });
    await db.insert(keeps).values({ programId: programId(10754) });

    await startCoordinator();
    const inQueue = async (queue: MiruneQueues['convert'], recordId: number) => {
      const row = (await convertedRows()).find((r) => r.mirakcRecordId === recordId);
      return (await queue.getJob(`convert-${row?.id}`)) !== undefined;
    };
    // 行ができたあとでジョブが積まれる。3つとも積まれるまで待つ
    await until(async () => {
      const rows = await convertedRows();
      if (rows.length !== 3) return undefined;
      const counts = await Promise.all(
        rows.map(
          async (row) =>
            (await probe.convert.getJob(`convert-${row.id}`)) ??
            (await probe.convertUrgent.getJob(`convert-${row.id}`)),
        ),
      );
      return counts.every((job) => job !== undefined) ? true : undefined;
    }, '3つの変換のジョブ');
    expect(await inQueue(probe.convertUrgent, 1793983367)).toBe(true);
    expect(await inQueue(probe.convertUrgent, 1793989999)).toBe(true);
    expect(await inQueue(probe.convert, 1793986140)).toBe(true);
  });

  it('積まれたあとに保存した番組は、合図（突き合わせ）でconvertに残らずconvert-urgentに移る', async () => {
    mock.recorders
      .get(RECORDER)
      ?.records.push(
        record({ id: 1793983367, programStart: now() - 90 * MIN, programDuration: 60 * MIN }),
      );
    await startCoordinator();
    const row = await until(async () => (await convertedRows())[0], '変換の行');
    const jobId = `convert-${row.id}`;
    await until(
      async () => ((await probe.convert.getJob(jobId)) === undefined ? undefined : true),
      '変換のジョブ',
    );
    expect(await probe.convertUrgent.getJob(jobId)).toBeUndefined();

    // 利用者が保存し、webが突き合わせの合図を送る（番組と同じ番号でkeepsに入る）
    await db.insert(users).values({ login: 'a@example.com', displayName: 'A' });
    const [kept] = await db
      .select({ id: programs.id })
      .from(programs)
      .where(eq(programs.mirakcProgramId, programId(10752)));
    await db.insert(keeps).values({ programId: kept?.id ?? 0 });
    await reconcileNow();

    await until(
      async () => ((await probe.convertUrgent.getJob(jobId)) === undefined ? undefined : true),
      'convert-urgentへの移動',
    );
    expect(await probe.convert.getJob(jobId)).toBeUndefined();
    const [history] = await db.select().from(jobs);
    expect(history).toMatchObject({ queue: 'convert-urgent', priority: 0 });
  });

  it('保存先（archive）がなければ積まず、登録されたら次の突き合わせで積む', async () => {
    await db.update(storages).set({ enabled: false }).where(eq(storages.kind, 'archive'));
    mock.recorders
      .get(RECORDER)
      ?.records.push(
        record({ id: 1793983367, programStart: now() - 90 * MIN, programDuration: 60 * MIN }),
      );
    await startCoordinator();
    await until(
      async () => ((await broadcastRows()).length === 1 ? true : undefined),
      '記録の取り込み',
    );
    await settle(300);
    expect(await convertedRows()).toHaveLength(0);

    await db.update(storages).set({ enabled: true }).where(eq(storages.kind, 'archive'));
    mock.emit('timeshift.record-started', { recorder: RECORDER, recordId: 1 });
    await until(async () => ((await convertedRows()).length === 1 ? true : undefined), '変換の行');
  });

  it('変換しない理由を放送画質の行に残し、変換の行ができたらnullに戻す', async () => {
    const t0 = now() - 6 * 60 * MIN;
    mock.recorders.get(RECORDER)?.records.push(
      // 残す時間帯の外（下で時間帯を空にする）
      record({ id: 1793983367, programStart: t0, programDuration: 60 * MIN }),
      // 5秒未満のかけら
      record({
        id: 1793986140,
        eventId: 10753,
        programStart: t0 + 60 * MIN,
        programDuration: 60 * MIN,
        duration: 3_000,
      }),
    );
    await db.update(channels).set({ keepHoursMask: 0 });
    try {
      await startCoordinator();
      const reasons = async () =>
        (await broadcastRows()).map((b) => [b.mirakcRecordId, b.convertSkipReason]);
      await until(async () => {
        const found = await reasons();
        return found.length === 2 && found.every(([, reason]) => reason !== null)
          ? found
          : undefined;
      }, '変換しない理由');
      expect(await reasons()).toEqual([
        [1793983367, 'outside_hours'],
        [1793986140, 'too_short'],
      ]);
      expect(await convertedRows()).toHaveLength(0);

      // 残す時間帯を広げると、変換が積まれ、理由はnullに戻る（5秒未満のかけらは変わらない）
      await db.update(channels).set({ keepHoursMask: 16_777_215 });
      mock.emit('timeshift.record-started', { recorder: RECORDER, recordId: 1 });
      await until(
        async () => ((await convertedRows()).length === 1 ? true : undefined),
        '変換の行',
      );
      // 理由を戻すのは、変換の行を作った直後（別の書き込み）
      await until(async () => {
        const found = await reasons();
        return found[0]?.[1] === null ? true : undefined;
      }, '理由が戻る');
      expect(await reasons()).toEqual([
        [1793983367, null],
        [1793986140, 'too_short'],
      ]);
    } finally {
      await db.update(channels).set({ keepHoursMask: 16_777_215 });
    }
  });

  it('保存先（archive）がなくて積めなかった記録にno_archiveを残し、積めたらnullに戻す', async () => {
    await db.update(storages).set({ enabled: false }).where(eq(storages.kind, 'archive'));
    mock.recorders
      .get(RECORDER)
      ?.records.push(
        record({ id: 1793983367, programStart: now() - 90 * MIN, programDuration: 60 * MIN }),
      );
    await startCoordinator();
    await until(async () => {
      const [row] = await broadcastRows();
      return row?.convertSkipReason === 'no_archive' ? true : undefined;
    }, 'no_archive');

    await db.update(storages).set({ enabled: true }).where(eq(storages.kind, 'archive'));
    mock.emit('timeshift.record-started', { recorder: RECORDER, recordId: 1 });
    await until(async () => {
      const [row] = await broadcastRows();
      return row?.convertSkipReason === null && (await convertedRows()).length === 1
        ? true
        : undefined;
    }, '理由がnullに戻る');
  });

  it('Redisのジョブを失っても、待ちの行から入れ直す', async () => {
    mock.recorders
      .get(RECORDER)
      ?.records.push(
        record({ id: 1793983367, programStart: now() - 90 * MIN, programDuration: 60 * MIN }),
      );
    await startCoordinator({ reconcileIntervalMs: 200 });
    await until(
      async () => ((await probe.convert.count()) === 1 ? true : undefined),
      '最初のジョブ',
    );
    await probe.convert.obliterate({ force: true });
    await until(async () => ((await probe.convert.count()) === 1 ? true : undefined), '入れ直し');
    expect(await db.select().from(jobs)).toHaveLength(1);
  });

  describe('設定を保存したあとの決め直し', () => {
    const signalReconcile = reconcileNow;
    const queueOne = async () => {
      mock.recorders
        .get(RECORDER)
        ?.records.push(
          record({ id: 1793983367, programStart: now() - 90 * MIN, programDuration: 60 * MIN }),
        );
      await startCoordinator();
      const row = await until(async () => (await convertedRows())[0], '変換の行');
      const jobId = `convert-${row.id}`;
      const job = await until(() => probe.convert.getJob(jobId), '変換のジョブ');
      return { row, jobId, job };
    };

    it('ルールを足すと、変換待ちの画質を新しい値に決め直してキューに積み直す（全角と半角は区別しない）', async () => {
      const { row, jobId, job } = await queueOne();
      expect(row.quality).toBe('standard');
      expect(job.data.quality).toBe('standard');

      // 番組名は「バズリズム０２」（全角）。半角で書いたキーワードでも当たる
      await db
        .insert(qualityRules)
        .values({ priority: 1, matchKind: 'keyword', pattern: 'バズリズム02', quality: 'high' });
      await signalReconcile();

      await until(
        async () => ((await convertedRows())[0]?.quality === 'high' ? true : undefined),
        '画質の書き換え',
      );
      const again = await until(async () => {
        const next = await probe.convert.getJob(jobId);
        return next?.data.quality === 'high' ? next : undefined;
      }, '積み直したジョブ');
      expect(again.data.quality).toBe('high');
      // 履歴の行は1つのまま
      expect(await db.select().from(jobs)).toHaveLength(1);
    });

    it('変換の設定の値を変えると、変換待ちのジョブの値も新しくなる', async () => {
      const { jobId } = await queueOne();
      const [fallback] = await db
        .select()
        .from(encodeProfiles)
        .where(sql`cardinality(${encodeProfiles.genreLv1}) = 0`);
      if (fallback === undefined) throw new Error('ジャンルが空の設定がない');
      const original = fallback.qualityParams;
      try {
        await db
          .update(encodeProfiles)
          .set({
            deinterlace: 'bob',
            qualityParams: {
              high: { qvbr: 30 },
              standard: { qvbr: 33, scale: { width: 1280, height: 720 } },
              long: { qvbr: 40 },
            },
          })
          .where(eq(encodeProfiles.id, fallback.id));
        await signalReconcile();

        const again = await until(async () => {
          const next = await probe.convert.getJob(jobId);
          return next?.data.profileSnapshot.deinterlace === 'bob' ? next : undefined;
        }, '新しい値のジョブ');
        expect(again.data.profileSnapshot.qualityParams.standard).toEqual({
          qvbr: 33,
          scale: { width: 1280, height: 720 },
        });
        const [row] = await convertedRows();
        expect(row?.profileSnapshot).toMatchObject({ deinterlace: 'bob' });
      } finally {
        await db
          .update(encodeProfiles)
          .set({ deinterlace: fallback.deinterlace, qualityParams: original })
          .where(eq(encodeProfiles.id, fallback.id));
      }
    });

    it('局の既定の変換の設定は、ジャンルに当たる設定がなければ使われる', async () => {
      const { row } = await queueOne();
      const [other] = await db
        .select()
        .from(encodeProfiles)
        .where(eq(encodeProfiles.name, 'アニメ'));
      if (other === undefined) throw new Error('同梱の設定がない');
      // 番組にジャンルがないので、今は「その他」。局の既定を「アニメ」にすると、それに決め直す
      expect(row.profileId).not.toBe(other.id);
      await db.update(channels).set({ defaultProfileId: other.id });
      try {
        await signalReconcile();
        await until(
          async () => ((await convertedRows())[0]?.profileId === other.id ? true : undefined),
          '局の既定への決め直し',
        );
      } finally {
        await db.update(channels).set({ defaultProfileId: null });
      }
    });

    it('変換しないルールを足すと、変換待ちを取り下げる（キューから外し、取り消しにして、DRに理由を書く）', async () => {
      const { row, jobId } = await queueOne();
      await db.insert(qualityRules).values({
        priority: 1,
        matchKind: 'keyword',
        pattern: 'バズリズム',
        skipConvert: true,
      });
      await signalReconcile();

      await until(
        async () => ((await convertedRows())[0]?.status === 'cancelled' ? true : undefined),
        '変換待ちの取り下げ',
      );
      expect(await probe.convert.getJob(jobId)).toBeUndefined();
      const [broadcast] = await mediaOfKind('broadcast');
      expect(broadcast?.convertSkipReason).toBe('rule_skip');
      expect(row.status).toBe('queued');
      // 取り下げたあとは積み直さない
      await settle(600);
      expect(await probe.convert.getJob(jobId)).toBeUndefined();
    });

    it('変換しないルールに当たる番組は、最初から変換の行を作らない', async () => {
      await db.insert(qualityRules).values({
        priority: 1,
        matchKind: 'keyword',
        pattern: 'バズリズム',
        skipConvert: true,
      });
      mock.recorders
        .get(RECORDER)
        ?.records.push(
          record({ id: 1793983367, programStart: now() - 90 * MIN, programDuration: 60 * MIN }),
        );
      await startCoordinator();
      const [broadcast] = await until(async () => {
        const rows = await mediaOfKind('broadcast');
        return rows[0]?.convertSkipReason === 'rule_skip' ? rows : undefined;
      }, '変換しない理由');
      expect(broadcast?.convertSkipReason).toBe('rule_skip');
      expect(await convertedRows()).toHaveLength(0);
    });

    it('実行中の変換には触らない', async () => {
      let release: () => void = () => undefined;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      const encoder = new Worker(
        queueNames.convert,
        async () => {
          await hold;
        },
        { connection: probeRedis(), prefix: BULL_PREFIX },
      );
      encoder.on('error', () => undefined);
      try {
        mock.recorders
          .get(RECORDER)
          ?.records.push(
            record({ id: 1793983367, programStart: now() - 90 * MIN, programDuration: 60 * MIN }),
          );
        await startCoordinator();
        const row = await until(async () => (await convertedRows())[0], '変換の行');
        const jobId = `convert-${row.id}`;
        const active = await until(async () => {
          const job = await probe.convert.getJob(jobId);
          return job !== undefined && (await job.getState()) === 'active' ? job : undefined;
        }, '実行中のジョブ');

        await db
          .insert(qualityRules)
          .values({ priority: 1, matchKind: 'keyword', pattern: 'バズ', quality: 'high' });
        await signalReconcile();
        await settle(600);

        const [after] = await convertedRows();
        expect(after?.quality).toBe('standard');
        const job = await probe.convert.getJob(jobId);
        expect(job?.id).toBe(active.id);
        expect(job?.data.quality).toBe('standard');
      } finally {
        release();
        await encoder.close();
      }
    });
  });
});

describe('coordinatorの起動のやり直し', () => {
  it('起動の途中で失敗したら、作ったWorkerを閉じてからやり直す（失敗のたびに増やさない）', async () => {
    // Workerを作ったあとに読む設定を壊しておき、起動を途中で失敗させる
    const setBackupEnabled = (value: string) =>
      db.execute(
        sql`insert into settings (key, value) values ('backup.enabled', ${value}::jsonb)
            on conflict (key) do update set value = excluded.value`,
      );
    const before = await db.execute<{ value: unknown }>(
      sql`select value from settings where key = 'backup.enabled'`,
    );
    await setBackupEnabled('"broken"');
    try {
      coordinator = createCoordinator({
        databaseUrl: pg.url,
        redisUrl,
        mirakcABaseUrl: mirakcUrl,
        workerName: 'test',
        log: pino({ level: 'silent' }),
        timings: fastTimings,
        backup: { dir: '/nonexistent', tools: { pgDump: null, pgRestore: null } },
      });
      // lockTtlMs（3秒）の1/3ごとにやり直すので、3回ほど失敗する
      await settle(3_500);
      // やり直しの途中で数えると、閉じている途中の回と作ったばかりの回が見える。閉じていなければ失敗の回数（3〜4）だけ増える
      expect(await probe.health.getWorkersCount()).toBeLessThanOrEqual(2);
      await setBackupEnabled('false');
      await coordinator.whenActive();
      // 最後に失敗した回のWorkerは、閉じ終わるまで少しの間数えられる
      await until(
        async () => (await probe.health.getWorkersCount()) === 1 || undefined,
        'healthのWorkerが1つになる',
      );
    } finally {
      const original = before[0]?.value;
      if (original === undefined)
        await db.execute(sql`delete from settings where key = 'backup.enabled'`);
      else await setBackupEnabled(JSON.stringify(original));
    }
  });
});

describe('全録に関わる出来事の記録（recording_events）', () => {
  const events = () =>
    db.select().from(recordingEvents).orderBy(asc(recordingEvents.at), asc(recordingEvents.id));
  const kinds = async () => (await events()).map((e) => e.kind);

  it('mirakcのイベントとその接続を、時刻つきで残す', async () => {
    const before = Date.now();
    await startCoordinator();
    await until(() => (mock.sseClients === 1 ? true : undefined), '/events の接続');
    await until(
      async () => ((await kinds()).includes('events_connected') ? true : undefined),
      '接続の記録',
    );

    mock.emit('timeshift.stopped', { recorder: RECORDER });
    mock.emit('timeshift.started', { recorder: RECORDER });
    mock.emit('timeshift.record-started', { recorder: RECORDER, recordId: 1793986140 });
    // 使わないイベントは残さない
    mock.emit('timeshift.record-updated', { recorder: RECORDER, recordId: 1 });
    await until(async () => ((await events()).length >= 4 ? true : undefined), 'イベントの記録');
    await settle(200);

    // 書き込みは待たずに並べて行うので、行の並びは時刻で見る（同じ時刻のものは順不同）
    const rows = await events();
    expect(rows.map((r) => `${r.kind}:${r.recorder ?? ''}`).sort()).toEqual(
      [
        'events_connected:',
        `recorder_started:${RECORDER}`,
        `recorder_stopped:${RECORDER}`,
        `record_started:${RECORDER}`,
      ].sort(),
    );
    for (const row of rows) expect(row.at.getTime()).toBeGreaterThanOrEqual(before - 1000);
  });

  it('接続が切れたらevents_disconnected、つなぎ直したらevents_connectedを残す', async () => {
    await startCoordinator();
    await until(() => (mock.sseClients === 1 ? true : undefined), '/events の接続');
    mock.dropConnections();
    await until(async () => {
      const found = await kinds();
      return found.filter((k) => k === 'events_connected').length === 2 ? found : undefined;
    }, 'つなぎ直し');
    const found = await kinds();
    expect(found.slice(0, 3)).toEqual([
      'events_connected',
      'events_disconnected',
      'events_connected',
    ]);
    const [, closed] = await events();
    expect(['closed', 'error']).toContain((closed?.payload as { reason?: string }).reason);
  });

  it('coordinatorを止めるときも、接続していたならevents_disconnectedを残す', async () => {
    await startCoordinator();
    await until(() => (mock.sseClients === 1 ? true : undefined), '/events の接続');
    // 接続の記録が書かれてから止める（モックが接続を数えるのは、coordinatorが接続に気づく前）
    await until(
      async () => ((await kinds()).includes('events_connected') ? true : undefined),
      '接続の記録',
    );
    await coordinator?.stop();
    coordinator = undefined;
    const rows = await events();
    expect(rows.map((r) => r.kind)).toEqual(['events_connected', 'events_disconnected']);
    expect(rows[1]?.payload).toMatchObject({ reason: 'stopped' });
  });

  it('接続できないまま再試行している間は、切断を残さない', async () => {
    mock.eventsDown = true;
    await startCoordinator();
    await settle(500);
    expect(await events()).toEqual([]);
  });
});

describe('チューナーの異常', () => {
  it('止まる・始まるを繰り返したら、通知を1回だけ記録する（Webhookがなければ送らない）', async () => {
    await startCoordinator();
    await until(() => (mock.sseClients === 1 ? true : undefined), '/events の接続');

    // 設定の反映による再起動は1回なので異常ではない
    mock.emit('timeshift.stopped', { recorder: RECORDER });
    mock.emit('timeshift.started', { recorder: RECORDER });
    await settle(300);
    expect(await db.select().from(notifications)).toHaveLength(0);

    for (let i = 0; i < 3; i += 1) {
      mock.emit('timeshift.stopped', { recorder: RECORDER });
      mock.emit('timeshift.started', { recorder: RECORDER });
    }
    const rows = await until(async () => {
      const found = await db.select().from(notifications);
      return found.length > 0 ? found : undefined;
    }, 'チューナー異常の記録');
    await settle(300);
    expect(await db.select().from(notifications)).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'tuner_fault',
      severity: 'error',
      dedupeKey: `tuner_fault:${RECORDER}`,
      sentAt: null,
    });
    expect(rows[0]?.message).toContain('日テレ１');
  });

  it('ネットワーク越しのマシンのチューナーで録っている局は、そのマシンとの接続を疑う文にする', async () => {
    const [host] = await db
      .insert(tunerHosts)
      .values({
        name: 'tuner-pc',
        kind: 'mirakurun',
        baseUrl: 'http://192.0.2.20:40772',
        displayName: '試験用チューナーPC',
      })
      .returning();
    if (host === undefined) throw new Error('マシンを登録できなかった');
    await db.insert(tuners).values({
      hostId: host.id,
      name: 'pt3-t1',
      band: 'gr',
      role: 'timeshift',
      remoteIndex: 0,
      sortOrder: 0,
    });
    try {
      await startCoordinator();
      await until(() => (mock.sseClients === 1 ? true : undefined), '/events の接続');
      for (let i = 0; i < 3; i += 1) {
        mock.emit('timeshift.stopped', { recorder: RECORDER });
        mock.emit('timeshift.started', { recorder: RECORDER });
      }
      const rows = await until(async () => {
        const found = await db.select().from(notifications);
        return found.length > 0 ? found : undefined;
      }, 'チューナー異常の記録');
      expect(rows[0]?.message).toBe(
        '日テレ１の全録が繰り返し止まっています。「試験用チューナーPC」との接続、またはそのマシンのチューナーに異常があるおそれがあります。',
      );
    } finally {
      await db.delete(tuners).where(eq(tuners.hostId, host.id));
      await db.delete(tunerHosts).where(eq(tunerHosts.id, host.id));
    }
  });
});

describe('EPGの取り込み', () => {
  const epg = (): MirakcProgram[] => [
    {
      id: programId(10752),
      eventId: 10752,
      serviceId: SERVICE_ID,
      networkId: NETWORK_ID,
      startAt: Date.UTC(2026, 10, 6, 16, 29),
      duration: 60 * MIN,
      name: 'バズリズム０２',
      description: '番組の説明',
      genres: [{ lv1: 4, lv2: 1, un1: 15, un2: 15 }],
      series: { id: 777, name: 'バズリズム' },
    },
    {
      id: programId(10753),
      eventId: 10753,
      serviceId: SERVICE_ID,
      networkId: NETWORK_ID,
      startAt: Date.UTC(2026, 10, 6, 17, 29),
      duration: 30 * MIN,
      name: '夜バゲット',
    },
    // 開始と長さが未定の番組は取り込まない（mirakcはnullで返す）
    {
      id: programId(10799),
      eventId: 10799,
      serviceId: SERVICE_ID,
      networkId: NETWORK_ID,
      startAt: null,
      duration: null,
      name: '未定',
    },
  ];

  it('起動時に取り込み、EPGの更新の合図で延長を反映する', async () => {
    mock.programs.set(MIRAKC_SERVICE_ID, epg());
    await startCoordinator();
    await until(
      async () => ((await db.select().from(programs)).length === 2 ? true : undefined),
      '番組の取り込み',
    );

    const [first] = await db
      .select()
      .from(programs)
      .where(eq(programs.mirakcProgramId, programId(10752)));
    expect(first).toMatchObject({
      name: 'バズリズム０２',
      description: '番組の説明',
      genres: [{ lv1: 4, lv2: 1 }],
      seriesBasis: 'eit_series',
    });
    expect(first?.seriesId).not.toBeNull();

    // 延長：終わりが10分延びる
    const list = epg();
    const target = list[0];
    if (target === undefined) throw new Error('fixture');
    target.duration = 70 * MIN;
    mock.programs.set(MIRAKC_SERVICE_ID, list);
    await until(async () => {
      mock.emit('epg.programs-updated', { serviceId: MIRAKC_SERVICE_ID });
      const [row] = await db
        .select()
        .from(programs)
        .where(eq(programs.mirakcProgramId, programId(10752)));
      return row?.durationMs === 70 * MIN ? true : undefined;
    }, '延長の反映');
    expect(await db.select().from(programs)).toHaveLength(2);
  });

  it('記録から作った番組の行を、あとからEPGが埋める', async () => {
    const programStart = Date.UTC(2026, 10, 6, 16, 29);
    mock.recorders.get(RECORDER)?.records.push(
      record({
        id: 1793983367,
        programStart,
        programDuration: 60 * MIN,
        startTime: programStart + 1_000,
      }),
    );
    await startCoordinator({ epgDebounceMs: 30 });
    await until(
      async () => ((await broadcastRows()).length === 1 ? true : undefined),
      '記録の取り込み',
    );
    mock.programs.set(MIRAKC_SERVICE_ID, epg());
    await until(async () => {
      mock.emit('epg.programs-updated', { serviceId: MIRAKC_SERVICE_ID });
      const [row] = await db
        .select()
        .from(programs)
        .where(eq(programs.mirakcProgramId, programId(10752)));
      return row?.description === '番組の説明' ? true : undefined;
    }, 'EPGによる補完');
  });
});

describe('registry：ルールと通知', () => {
  const registerWith = async (overrides: Record<string, unknown>) => {
    mock.recorders
      .get(RECORDER)
      ?.records.push(
        record({ id: 1793983367, programStart: Date.now() - 90 * MIN, programDuration: 60 * MIN }),
      );
    await startCoordinator();
    const queued = await until(async () => (await convertedRows())[0], '変換の行');
    const [archive] = await db.select().from(storages).where(eq(storages.kind, 'archive'));
    await probe.registry.add(
      'registry',
      {
        kind: 'register-converted',
        mediaId: queued.id,
        result: {
          storageId: archive?.id ?? 0,
          path: '/srv/mirune/archive/test/日テレ１/2026/11/x.ts',
          sizeBytes: 2_500_000_000,
          durationMs: 3_599_000,
          probe: null,
          sha256: null,
          thumbnailPath: null,
          sourceTei: 0,
          sourceCcErrors: 0,
          metrics: {},
          ...overrides,
        },
      },
      { jobId: `registry-${queued.id}-0` },
    );
    return until(async () => {
      const [row] = await convertedRows();
      return row?.status === 'ready' ? row : undefined;
    }, 'ready');
  };
  const days = (row: { expiresAt: Date | null; recordedTo: Date | null }) =>
    ((row.expiresAt?.getTime() ?? 0) - (row.recordedTo?.getTime() ?? 0)) / 86_400_000;

  it('当たる品質ルールに保持期間があれば、それで期限を決める', async () => {
    await db
      .insert(qualityRules)
      .values({ priority: 1, matchKind: 'keyword', pattern: 'バズ', retentionDays: 30 });
    expect(days(await registerWith({}))).toBe(30);
  });

  it('上書きで頭が切り詰められた記録を変換したら、録り始めと「途中から」の印を直し、番組ごとに1回通知する', async () => {
    const ready = await registerWith({ recordStartMs: Date.now() - 80 * MIN });
    expect(ready.isPartial).toBe(true);
    expect(Math.abs((ready.recordedFrom?.getTime() ?? 0) - (Date.now() - 80 * MIN))).toBeLessThan(
      60_000,
    );
    // 通知は登録のトランザクションのあとに出すため、readyになってから少し遅れる
    const sent = await until(async () => {
      const rows = await db
        .select()
        .from(notifications)
        .where(eq(notifications.kind, 'record_head_lost'));
      return rows.length > 0 ? rows : undefined;
    }, '頭が欠けた通知');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.message).toContain('番組の頭が欠けています');
  });

  it('自動保存のルールに当たる番組は、登録のときに保存される（残した人はなし。このMiruneで共通）', async () => {
    await db.insert(users).values([{ login: 'viewer:2', displayName: 'ユーザー' }]);
    await db.insert(qualityRules).values({
      priority: 1,
      matchKind: 'keyword',
      pattern: 'バズ',
      autoKeep: true,
      createdAt: new Date(Date.now() - 3 * 3_600_000),
    });
    const ready = await registerWith({});
    const saved = await db.select().from(keeps);
    expect(saved).toHaveLength(1);
    expect(saved[0]?.programId).toBe(ready.programId);
    expect(await db.select({ userId: keepOwners.userId }).from(keepOwners)).toEqual([
      { userId: null },
    ]);
  });

  it('自動保存のルールがあれば、ユーザーがいなくても残す（利用者の行は作らない）', async () => {
    await db.insert(qualityRules).values({
      priority: 1,
      matchKind: 'keyword',
      pattern: 'バズ',
      autoKeep: true,
      createdAt: new Date(Date.now() - 3 * 3_600_000),
    });
    await registerWith({});
    expect(await db.select().from(keeps)).toHaveLength(1);
    expect(await db.select({ userId: keepOwners.userId }).from(keepOwners)).toEqual([
      { userId: null },
    ]);
    expect(await db.select().from(users)).toHaveLength(0);
  });

  it('ルールを作った時刻より前に放送が終わった番組は、登録のときに自動で残さない', async () => {
    await db.insert(users).values({ login: 'admin@example.com', displayName: '管理者' });
    // 番組は30分前に終わっている。ルールはそのあとに作った
    await db
      .insert(qualityRules)
      .values({ priority: 1, matchKind: 'keyword', pattern: 'バズ', autoKeep: true });
    await registerWith({});
    expect(await db.select().from(keeps)).toHaveLength(0);
  });

  it('ドロップとエラーが多い録画でも、登録のときには通知しない（局ごとに1日1回、翌朝にまとめる。signal-digest.integration.test.ts）', async () => {
    await registerWith({ sourceTei: 9000, sourceCcErrors: 1000 });
    await settle(500);
    expect(await db.select().from(notifications)).toHaveLength(0);
  });
});

describe('registryとjobsへの写し', () => {
  const result = (storageId: number) => ({
    storageId,
    path: '/srv/mirune/archive/test/日テレ１/2026/11/x.ts',
    sizeBytes: 2_500_000_000,
    durationMs: 3_599_000,
    probe: { streams: 4, hasCaption: true },
    sha256: null,
    thumbnailPath: null,
    sourceTei: 12,
    sourceCcErrors: 3,
    metrics: { fps: 501.76 },
  });

  async function queueOne(): Promise<number> {
    mock.recorders
      .get(RECORDER)
      ?.records.push(
        record({ id: 1793983367, programStart: Date.now() - 90 * MIN, programDuration: 60 * MIN }),
      );
    await startCoordinator();
    const row = await until(async () => (await convertedRows())[0], '変換の行');
    // 履歴（jobs）の行は、変換の行ができたあとで作られる。結果の登録などが先に来ても拾えるよう、できるまで待つ
    await until(
      async () =>
        (await db.select().from(jobs).where(eq(jobs.mediaId, row.id))).length > 0
          ? true
          : undefined,
      '変換の履歴',
    );
    return row.id;
  }

  it('結果を登録するとreadyになり、期限・容量・乱れの回数が入る。重複しても1回', async () => {
    const mediaId = await queueOne();
    const [archive] = await db.select().from(storages).where(eq(storages.kind, 'archive'));
    const storageId = archive?.id ?? 0;

    for (let i = 0; i < 2; i += 1) {
      await probe.registry.add(
        'registry',
        { kind: 'register-converted', mediaId, result: result(storageId) },
        { jobId: `registry-${mediaId}-${i}` },
      );
    }
    const ready = await until(async () => {
      const [row] = await convertedRows();
      return row?.status === 'ready' ? row : undefined;
    }, 'ready');
    await settle(300);

    expect(ready).toMatchObject({
      path: '/srv/mirune/archive/test/日テレ１/2026/11/x.ts',
      sizeBytes: 2_500_000_000,
      sourceTei: 12,
      sourceCcErrors: 3,
    });
    // 保持期間（既定14日）は録画の終わりから数える
    const days =
      ((ready.expiresAt?.getTime() ?? 0) - (ready.recordedTo?.getTime() ?? 0)) / 86_400_000;
    expect(days).toBe(14);

    const [after] = await db.select().from(storages).where(eq(storages.id, storageId));
    expect(after?.usedBytes).toBe(2_500_000_000);
    const [history] = await db.select().from(jobs);
    expect(history).toMatchObject({ state: 'completed' });
    expect(history?.metrics).toMatchObject({ fps: 501.76 });
    // 字幕の流れがあるだけでは字幕ありにしない（中身が空の局がある）。字幕を取り出したときに行の数で決める
    const [program] = await db.select().from(programs).where(eq(programs.id, ready.programId));
    expect(program?.hasCaption).toBeNull();
  });

  function withEncoder(handler: Worker['processFn']) {
    const worker = new Worker(queueNames.convert, handler, {
      connection: probeRedis(),
      prefix: BULL_PREFIX,
      settings: { backoffStrategy: () => 20 },
    });
    worker.on('error', () => undefined);
    return worker;
  }

  /** 積み直されたジョブ。取り除く途中の古いジョブ（状態がfailedでも待ちでもない）は数えない */
  async function requeuedJob(jobId: string) {
    const found = await probe.convert.getJob(jobId);
    if (found === undefined) return undefined;
    const state = await found.getState();
    return ['waiting', 'prioritized', 'delayed', 'active'].includes(state) ? found : undefined;
  }

  it('encoderの進み具合をprogram_mediaに、再試行と最終失敗をjobsと通知に写す', async () => {
    const stages: string[] = [];
    const encoder = withEncoder(async (job) => {
      await job.updateProgress({ stage: 'encoding', percent: 10 });
      // 進み具合のイベントがprogram_mediaに写るのを待つ
      const status = await until(async () => {
        const [row] = await convertedRows();
        return row?.status === 'encoding' ? row.status : undefined;
      }, '進み具合が写る');
      stages.push(status);
      throw new Error('エンコーダーが落ちた');
    });
    try {
      const mediaId = await queueOne();
      await until(async () => {
        const [row] = await convertedRows();
        return row?.status === 'failed' ? true : undefined;
      }, '最終失敗');
      const [history] = await db.select().from(jobs).where(eq(jobs.mediaId, mediaId));
      expect(history).toMatchObject({ state: 'failed', attempt: convertJobOptions.attempts });
      expect(history?.error).toContain('エンコーダーが落ちた');
      // 通知は、行がfailedになったあとに記録される（読み込みが重いと少し遅れる）
      const note = await until(async () => {
        const [found] = await db
          .select()
          .from(notifications)
          .where(eq(notifications.kind, 'convert_failed'));
        return found;
      }, '変換の失敗の通知');
      expect(note.message).toContain('バズリズム02');
      expect(stages).toContain('encoding');
    } finally {
      await encoder.close();
    }
  });

  it('encoderの割合・残りの目安・マシンの名前をjobsに写し、最終失敗で消す（画面「処理の状況」）', async () => {
    let seen: { progress?: unknown; workerId: number | null } | undefined;
    // 変換マシンの行（本番ではworkerの起動時に登録される。名前は進み具合に添える値と同じ）
    await db
      .insert(workers)
      .values({ name: 'test', roles: ['encoder'], flavor: 'nvidia' })
      .onConflictDoNothing();
    const encoder = withEncoder(async (job) => {
      await job.updateProgress({ stage: 'encoding', percent: 42.5, etaSec: 300, worker: 'test' });
      seen = await until(async () => {
        const [row] = await db.select().from(jobs);
        const progress = (row?.metrics as { progress?: unknown } | null)?.progress;
        return progress === undefined ? undefined : { progress, workerId: row?.workerId ?? null };
      }, '進み具合がjobsに写る');
      throw new Error('エンコーダーが落ちた');
    });
    try {
      const mediaId = await queueOne();
      await until(async () => {
        const [row] = await convertedRows();
        return row?.status === 'failed' ? true : undefined;
      }, '最終失敗');
      const [registered] = await db.select().from(workers).where(eq(workers.name, 'test'));
      expect(seen?.progress).toMatchObject({ percent: 42.5, etaSec: 300 });
      expect(typeof (seen?.progress as { at: string }).at).toBe('string');
      expect(seen?.workerId).toBe(registered?.id);
      // 失敗したあとに進み具合が残らない（完了後のmetricsと取り違えない）
      const [history] = await db.select().from(jobs).where(eq(jobs.mediaId, mediaId));
      expect(history).toMatchObject({ state: 'failed', metrics: null });
    } finally {
      await encoder.close();
    }
  });

  it('最終失敗のあとに行が待ちへ戻されたら（画面の「変換をやり直す」）、失敗の印を取り除いて同じIDで積み直す', async () => {
    const failing = withEncoder(() => Promise.reject(new Error('エンコーダーが落ちた')));
    let mediaId: number;
    try {
      mediaId = await queueOne();
      await until(async () => {
        const [row] = await convertedRows();
        return row?.status === 'failed' ? true : undefined;
      }, '最終失敗');
    } finally {
      await failing.close();
    }
    const jobId = `convert-${mediaId}`;
    const failedJob = await until(async () => {
      const found = await probe.convert.getJob(jobId);
      return found !== undefined && (await found.getState()) === 'failed' ? found : undefined;
    }, '失敗のジョブ');
    expect(failedJob).toBeDefined();

    // 失敗の直後は取り除かない（jobs-mirrorが行をfailedにするまでの間に当たらないよう、少し置く）
    await db.update(programMedia).set({ status: 'queued' }).where(eq(programMedia.id, mediaId));
    // webのsignalReconcileと同じ合図（全recorderの突き合わせ）
    await reconcileNow();
    expect(await (await probe.convert.getJob(jobId))?.getState()).toBe('failed');

    // 失敗から時間がたてば、積み直す
    const redis = probeRedis();
    await redis.hset(`${BULL_PREFIX}:convert:${jobId}`, 'finishedOn', String(Date.now() - 120_000));
    await redis.quit();
    await reconcileNow();
    const requeued = await until(() => requeuedJob(jobId), '積み直し');
    expect(requeued.attemptsMade).toBe(0);
    // 履歴は新しい行が加わる（前の失敗の行は残る）
    const history = await db.select().from(jobs).where(eq(jobs.mediaId, mediaId));
    expect(history.map((h) => h.state).sort()).toEqual(['failed', 'queued']);

    // やり直した変換が完了すれば、jobsはcompletedになる
    const encoder = withEncoder(() => Promise.resolve('done'));
    try {
      await until(async () => {
        const [row] = await db
          .select()
          .from(jobs)
          .where(and(eq(jobs.mediaId, mediaId), eq(jobs.state, 'completed')));
        return row;
      }, 'やり直しの完了');
    } finally {
      await encoder.close();
    }
  }, 40_000);

  it('元の映像の読み取りで止まって失敗した変換を積み直すと、ペイロードに印を付ける（最初の試行からavswで読む）', async () => {
    const failing = withEncoder(() =>
      Promise.reject(
        new Error(
          '/usr/bin/tsreplace が失敗した（終了コード1）\navcuvid: corrupt packet in video\nINPUT: Error in reader: undefined behavior..',
        ),
      ),
    );
    let mediaId: number;
    try {
      mediaId = await queueOne();
      await until(async () => {
        const [row] = await convertedRows();
        return row?.status === 'failed' ? true : undefined;
      }, '最終失敗');
    } finally {
      await failing.close();
    }
    const jobId = `convert-${mediaId}`;
    // 最初のジョブには印がない（初めての試行は）
    const first = await probe.convert.getJob(jobId);
    expect(first?.data.inputReadFailed).toBeUndefined();

    await db.update(programMedia).set({ status: 'queued' }).where(eq(programMedia.id, mediaId));
    const redis = probeRedis();
    await redis.hset(`${BULL_PREFIX}:convert:${jobId}`, 'finishedOn', String(Date.now() - 120_000));
    await redis.quit();
    await reconcileNow();
    const requeued = await until(() => requeuedJob(jobId), '積み直し');
    expect(requeued.attemptsMade).toBe(0);
    expect(requeued.data.inputReadFailed).toBe(true);
  }, 40_000);

  it('encoderが完了を返したらjobsをcompletedにする', async () => {
    const encoder = withEncoder(() => Promise.resolve('done'));
    try {
      const mediaId = await queueOne();
      await until(async () => {
        const [row] = await db
          .select()
          .from(jobs)
          .where(and(eq(jobs.mediaId, mediaId), eq(jobs.state, 'completed')));
        return row;
      }, 'jobsのcompleted');
    } finally {
      await encoder.close();
    }
  });
});
