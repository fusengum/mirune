import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Database,
  channels,
  cmAnalyses,
  cmLogos,
  createDb,
  ensureTimeshiftRecording,
  keeps,
  programMedia,
  programs,
  runMigrations,
  seed,
  users,
  workers,
} from '@mirune/shared/db';
import {
  BULL_PREFIX,
  type CmDetectPayload,
  type CmLogoPayload,
  type MiruneQueues,
  createQueues,
  createRedisConnection,
  queueNames,
  redisKeys,
} from '@mirune/shared/queue';
import { type TestService, startTestPostgres, startTestRedis } from '@mirune/shared/testing';
import { CM_COPY_UNREADABLE_ERROR } from '@mirune/shared/domain';
import { type CmQueueSources, readCmQueueSnapshot } from './cm-queue';
import { loadCmStatus } from './cm-status';
import { loadKeepCopyStatus } from './keep-copy-status';
import { cmDetectWaitingReason } from './processing-status-messages';
import { reviveCmStatus, reviveKeepCopyStatus, toWire } from './processing-status-wire';

/*
 * 処理の状況のCMスキップと残した番組のDRの区画：キュー（本物のRedisとBullMQ）とDB（本物のPostgres）から、
 * 実行中の仕事と進み具合、待ちの数、最近の分からなかった番組、始めない理由の材料を読む
 */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

/*
 * ジョブを実行中（active）にするにはBullMQのWorkerが要る。webはbullmqに直接は依存しないので、
 * sharedのものを借りる（試験のみ）
 */
interface TestWorker {
  close: () => Promise<void>;
}
type WorkerConstructor = new (
  name: string,
  processor: (job: { updateProgress: (value: object) => Promise<void> }) => Promise<unknown>,
  options: { connection: unknown; prefix: string; concurrency: number },
) => TestWorker;
const requireFromShared = createRequire(
  fileURLToPath(new URL('../../../../packages/shared/package.json', import.meta.url)),
);
const { Worker } = requireFromShared('bullmq') as { Worker: WorkerConstructor };

let pg: TestService;
let rd: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let redis: ReturnType<typeof createRedisConnection>;
let queues: MiruneQueues;
let sources: CmQueueSources;
const running: TestWorker[] = [];
let release: () => void = () => undefined;
const released = new Promise<void>((resolve) => {
  release = resolve;
});

const NOW = new Date();
const MIN = 60_000;
const DAY = 86_400_000;
let kodama: number;
let hoshizora: number;
let activeLogo: number;
let scanningLogo: number;
let sequence = 0;

async function addProgram(channelId: number, name: string): Promise<number> {
  sequence += 1;
  const id = 9_000_000 + sequence;
  await db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id,
      mirakcProgramId: id,
      channelId,
      eventId: sequence,
      startAt: new Date(NOW.getTime() - DAY - sequence * 60 * MIN),
      endAt: new Date(NOW.getTime() - DAY - sequence * 60 * MIN + 30 * MIN),
      durationMs: 30 * MIN,
      name,
    });
  return id;
}

async function addAnalysis(input: {
  programId: number;
  recordId: number;
  logoId: number;
  status: 'queued' | 'done' | 'skipped' | 'failed';
  skipReason?: 'overwritten' | 'size_mismatch' | 'logo_absent' | 'implausible' | 'logo_retired';
  finishedAt?: Date;
}): Promise<number> {
  // 同じ記録の行は同じ録画に結ぶ
  const recordingId = await ensureTimeshiftRecording(db, {
    programId: input.programId,
    recorder: 'ch_3273601024',
    recordId: input.recordId,
    recordedFrom: null,
  });
  const [row] = await db
    .insert(cmAnalyses)
    .values({
      recordingId,
      logoId: input.logoId,
      status: input.status,
      skipReason: input.skipReason ?? null,
      methodVersion: 1,
      finishedAt: input.finishedAt ?? null,
    })
    .returning({ id: cmAnalyses.id });
  if (row === undefined) throw new Error('検出の行を作れなかった');
  return row.id;
}

/** 実行中にして、releaseまで待たせる。進み具合を1回書く */
function hold(name: string, progress: object): Promise<void> {
  let started: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  running.push(
    new Worker(
      name,
      async (job) => {
        await job.updateProgress(progress);
        started();
        await released;
        return null;
      },
      { connection: redis.duplicate(), prefix: BULL_PREFIX, concurrency: 1 },
    ),
  );
  return ready;
}

const readQueue = (names: readonly string[]) => readCmQueueSnapshot(sources, names);

beforeAll(async () => {
  [pg, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  await seed(db);
  redis = createRedisConnection(rd.url);
  queues = createQueues(redis);
  sources = {
    cmLogo: queues.cmLogo,
    cmDetect: queues.cmDetect,
    convertUrgent: queues.convertUrgent,
    redis: { exists: (key) => redis.exists(key), get: (key) => redis.get(key) },
  };
  const rows = await db
    .insert(channels)
    .values([
      {
        networkId: 32736,
        serviceId: 1024,
        mirakcServiceId: 3273601024,
        name: 'こだまテレビ',
        type: 'GR',
        channel: '25',
        transportGroup: 'GR25',
        timeshiftEnabled: true,
        sortOrder: 1,
      },
      {
        networkId: 32737,
        serviceId: 1032,
        mirakcServiceId: 3273701032,
        name: 'ほしぞら放送',
        type: 'GR',
        channel: '26',
        transportGroup: 'GR26',
        timeshiftEnabled: true,
        sortOrder: 2,
      },
    ])
    .returning({ id: channels.id });
  if (rows[0] === undefined || rows[1] === undefined) throw new Error('局を作れなかった');
  kodama = rows[0].id;
  hoshizora = rows[1].id;
  await db.insert(workers).values({
    name: 'server',
    roles: ['coordinator', 'encoder'],
    flavor: 'nvidia',
    capabilities: { cm: { dtvindex: '1' } },
    lastHeartbeatAt: new Date(NOW.getTime() - 30_000),
    status: 'online',
  });
}, 240_000);

afterAll(async () => {
  release();
  await Promise.all(running.map((w) => w.close()));
  await queues.close();
  await redis.quit();
  await handle.close();
  await Promise.all([pg.stop(), rd.stop()]);
}, 60_000);

describe('CMスキップを使っていないとき', () => {
  it('ロゴを作った局がなければusedはfalseで、キューは空', async () => {
    const status = await loadCmStatus(db, readQueue, NOW);
    expect(status.used).toBe(false);
    expect(status.queueReadable).toBe(true);
    expect(status.logo.active).toEqual([]);
    expect(status.detect).toEqual({ active: [], waiting: 0 });
    expect(status.failures.count).toBe(0);
    expect(status.machines).toEqual([
      expect.objectContaining({ name: 'server', available: true, windowStart: null }),
    ]);
  });
});

describe('CMスキップを使っているとき', () => {
  let activeAnalysis: number;
  let programName: string;

  beforeAll(async () => {
    const [active, scanning] = await db
      .insert(cmLogos)
      .values([
        {
          channelId: kodama,
          version: 1,
          status: 'active',
          verdict: 'good',
          frameWidth: 1440,
          frameHeight: 1080,
          lgd: Buffer.from([0]),
          activatedAt: new Date(NOW.getTime() - 3 * DAY),
          mismatchSince: new Date(NOW.getTime() - DAY),
        },
        {
          channelId: hoshizora,
          version: 1,
          status: 'scanning',
          frameWidth: 1440,
          frameHeight: 1080,
        },
      ])
      .returning({ id: cmLogos.id });
    if (active === undefined || scanning === undefined) throw new Error('ロゴを作れなかった');
    activeLogo = active.id;
    scanningLogo = scanning.id;

    programName = '連続ドラマ「ひだまりの家」';
    const running = await addProgram(kodama, programName);
    activeAnalysis = await addAnalysis({
      programId: running,
      recordId: 101,
      logoId: activeLogo,
      status: 'queued',
    });
    for (const recordId of [102, 103]) {
      await addAnalysis({
        programId: await addProgram(kodama, `待ち${recordId}`),
        recordId,
        logoId: activeLogo,
        status: 'queued',
      });
    }
    // 分からなかった番組：数えるもの（道具の失敗、ロゴが映っていない）
    await addAnalysis({
      programId: await addProgram(kodama, '失敗した番組'),
      recordId: 201,
      logoId: activeLogo,
      status: 'failed',
      finishedAt: new Date(NOW.getTime() - 2 * 3_600_000),
    });
    await addAnalysis({
      programId: await addProgram(kodama, 'ロゴのない番組'),
      recordId: 202,
      logoId: activeLogo,
      status: 'skipped',
      skipReason: 'logo_absent',
      finishedAt: new Date(NOW.getTime() - 3_600_000),
    });
    // 数えないもの：8日前、局がロゴをやめた、大きさが違ったが別のロゴで調べられた
    await addAnalysis({
      programId: await addProgram(kodama, '古い失敗'),
      recordId: 203,
      logoId: activeLogo,
      status: 'failed',
      finishedAt: new Date(NOW.getTime() - 8 * DAY),
    });
    await addAnalysis({
      programId: await addProgram(kodama, 'ロゴをやめた番組'),
      recordId: 204,
      logoId: activeLogo,
      status: 'skipped',
      skipReason: 'logo_retired',
      finishedAt: new Date(NOW.getTime() - 3_600_000),
    });
    const other = await addProgram(kodama, '別のロゴで調べた番組');
    await addAnalysis({
      programId: other,
      recordId: 205,
      logoId: activeLogo,
      status: 'skipped',
      skipReason: 'size_mismatch',
      finishedAt: new Date(NOW.getTime() - 3_600_000),
    });
    await addAnalysis({
      programId: other,
      recordId: 205,
      logoId: scanningLogo,
      status: 'done',
      finishedAt: new Date(NOW.getTime() - 1_800_000),
    });

    // キュー：番組ごとの検出を1本実行中に、ロゴの解析を1本実行中にし、もう1本を待たせる
    const detectPayload = {
      analysisId: activeAnalysis,
      attempt: 0,
      recorder: 'ch_3273601024',
      recordId: 101,
      programId: running,
      channelId: kodama,
      serviceId: 1024,
      mirakcABaseUrl: 'http://192.0.2.10:40772',
      expectedSizeBytes: 1,
      expectedDurationMs: 1,
      overwriteAtMs: null,
      logo: { id: activeLogo, sha256: '0'.repeat(64), frameWidth: 1440, frameHeight: 1080 },
    } satisfies CmDetectPayload;
    await queues.cmDetect.add('cm-detect', detectPayload, {
      jobId: `cm-detect-${activeAnalysis}-0`,
    });
    await queues.cmLogo.add(
      'logo-scan',
      { kind: 'logo-scan', logoId: scanningLogo } as unknown as CmLogoPayload,
      { jobId: `cm-logo-${scanningLogo}-logo-scan-0` },
    );
    await queues.cmLogo.add(
      'logo-frames',
      { kind: 'logo-frames', logoId: 999 } as unknown as CmLogoPayload,
      { jobId: 'cm-logo-999-logo-frames-0' },
    );
    await Promise.all([
      hold(queueNames.cmDetect, { stage: 'chapter', worker: 'server' }),
      hold(queueNames.cmLogo, {
        kind: 'logo-scan',
        percent: 42.5,
        scenes: 800,
        uniformScenes: 120,
        etaSec: 90,
        worker: 'server',
      }),
    ]);
    // 始めない理由の材料
    await redis.set(redisKeys.workerTranscodes('server'), '1');
    await redis.set(redisKeys.cmLogoLock, '1');
  }, 60_000);

  it('実行中の仕事と進み具合、待ちの数（実行中の行を除く）を読む', async () => {
    const status = await loadCmStatus(db, readQueue, NOW);
    expect(status.used).toBe(true);
    expect(status.queueReadable).toBe(true);
    expect(status.mismatch).toEqual([{ channelId: kodama, name: 'こだまテレビ' }]);
    expect(status.detect.active).toEqual([
      expect.objectContaining({
        analysisId: activeAnalysis,
        programName,
        channelName: 'こだまテレビ',
        stage: 'chapter',
        // マシンが1台なので呼び名は出さない
        machine: null,
      }),
    ]);
    expect(status.detect.waiting).toBe(2);
    expect(status.logo.active).toEqual([
      expect.objectContaining({
        logoId: scanningLogo,
        channelId: hoshizora,
        channelName: 'ほしぞら放送',
        kind: 'logo-scan',
        percent: 42.5,
        scenes: 800,
        uniformScenes: 120,
        etaSec: 90,
      }),
    ]);
    // ロゴのない仕事（id 999）は実行中としては出さないが、待ちには数える
    expect(status.logo.waiting).toBe(1);
    expect(status.gate).toEqual({
      draining: false,
      urgentWaiting: 0,
      cmLogoBusy: true,
      transcodes: { server: 1 },
      // encoderが同時に調べてよい数を書いていないマシンは入れない（1本とみなす）
      slots: {},
      convertPending: 0,
    });
  });

  it('JSONで運んだ状況を、時刻もDateに戻して同じにできる（画面の取り直し）', async () => {
    const status = await loadCmStatus(db, readQueue, NOW);
    expect(status.failures.items.length).toBeGreaterThan(0);
    expect(reviveCmStatus(toWire(status))).toEqual(status);
    const keepCopy = await loadKeepCopyStatus(db);
    expect(reviveKeepCopyStatus(toWire(keepCopy))).toEqual(keepCopy);
  });

  it('最近7日間の分からなかった番組を、新しい順に理由つきで数える', async () => {
    const status = await loadCmStatus(db, readQueue, NOW);
    expect(status.failures.count).toBe(2);
    expect(status.failures.items.map((item) => [item.programName, item.reason])).toEqual([
      ['ロゴのない番組', 'logo_absent'],
      ['失敗した番組', 'failed'],
    ]);
  });

  it('始めない理由：ロゴの解析が動作中', async () => {
    const status = await loadCmStatus(db, readQueue, NOW);
    expect(
      cmDetectWaitingReason({
        waiting: status.detect.waiting,
        active: status.detect.active.length,
        machines: status.machines,
        gate: status.gate,
        hour: status.hour,
      }),
    ).toEqual({ kind: 'cm-logo' });
  });

  it('キューを読めなくても、DBの分は返す', async () => {
    const status = await loadCmStatus(db, () => Promise.reject(new Error('接続できない')), NOW);
    expect(status.queueReadable).toBe(false);
    expect(status.gate).toBeNull();
    expect(status.detect.active).toEqual([]);
    // 実行中かどうか分からないので、queuedの行をすべて待ちとする
    expect(status.detect.waiting).toBe(3);
    expect(status.failures.count).toBe(2);
    expect(status.used).toBe(true);
  });
});

describe('残した番組のDR（放送画質）', () => {
  it('残している番組と進み具合、準備中の数を読む', async () => {
    const [user] = await db
      .insert(users)
      .values({ login: 'sample@example.com', displayName: 'ふうせん' })
      .returning({ id: users.id });
    if (user === undefined) throw new Error('利用者を作れなかった');
    const copying = await addProgram(hoshizora, 'ドキュメント「森の一年」');
    const pending = [await addProgram(hoshizora, '準備1'), await addProgram(hoshizora, '準備2')];
    const copied = await addProgram(hoshizora, '残した');
    await db.insert(keeps).values([
      { programId: copying, broadcastCopy: 'copying', broadcastCopyPercent: 40 },
      ...pending.map((programId) => ({
        programId,
        broadcastCopy: 'pending' as const,
      })),
      { programId: copied, broadcastCopy: 'copied' },
    ]);
    const status = await loadKeepCopyStatus(db);
    expect(status.copying).toEqual([
      expect.objectContaining({
        programId: copying,
        programName: 'ドキュメント「森の一年」',
        channelName: 'ほしぞら放送',
        percent: 40,
      }),
    ]);
    expect(status.pendingCount).toBe(2);
  });
});

describe('「残す」でコピーしたDRがある番組の「上書きされた」', () => {
  async function overwritten(
    recordId: number,
    name: string,
    error: string | null,
    copied: boolean,
  ) {
    const programId = await addProgram(hoshizora, name);
    const id = await addAnalysis({
      programId,
      recordId,
      logoId: activeLogo,
      status: 'skipped',
      skipReason: 'overwritten',
      finishedAt: new Date(NOW.getTime() - MIN),
    });
    await db.update(cmAnalyses).set({ error }).where(eq(cmAnalyses.id, id));
    if (copied) {
      await db.insert(programMedia).values({
        programId,
        recordingId: await ensureTimeshiftRecording(db, {
          programId,
          recorder: 'ch_3273601024',
          recordId,
          recordedFrom: null,
        }),
        kind: 'broadcast',
        status: 'copied',
        path: '/srv/mirune/archive/a.ts',
      });
    }
  }

  it('コピーがあって調べ直す前のものは数えず、コピーも読めなかったものは専用の理由で数える', async () => {
    const before = await loadCmStatus(db, readQueue, NOW);
    await overwritten(7_700_001, 'コピーあり（調べ直す）', '記録が上書きされていた', true);
    await overwritten(7_700_002, 'コピーも読めない', CM_COPY_UNREADABLE_ERROR, true);
    await overwritten(7_700_003, 'コピーなし', '記録が上書きされていた', false);
    const status = await loadCmStatus(db, readQueue, NOW);
    expect(status.failures.count).toBe(before.failures.count + 2);
    expect(status.failures.items.map((item) => [item.programName, item.reason])).toEqual(
      expect.arrayContaining([
        ['コピーも読めない', 'copy_unreadable'],
        ['コピーなし', 'overwritten'],
      ]),
    );
    expect(status.failures.items.map((item) => item.programName)).not.toContain(
      'コピーあり（調べ直す）',
    );
  });
});
