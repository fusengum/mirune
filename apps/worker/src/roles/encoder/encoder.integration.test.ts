import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, asc, eq, sql } from 'drizzle-orm';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  insertKeep,
  jobs,
  keeps,
  notifications,
  programMedia,
  programs,
  runMigrations,
  seed,
  storages,
  users,
  writeSetting,
} from '@mirune/shared/db';
import { jstHourOf, serializeWorkerSettings } from '@mirune/shared/domain';
import { loadEnv } from '@mirune/shared/env';
import {
  type MiruneQueues,
  createQueues,
  createRedisConnection,
  jobIds,
  redisKeys,
} from '@mirune/shared/queue';
import { MockMirakc } from '../../testing/mock-mirakc';
import { buildTs } from '../../testing/ts-fixture';
import { type Coordinator, createCoordinator } from '../coordinator/coordinator';
import { GpuGuard } from '../../gpu/guard';
import { startEncoder } from './index';
import type { RunningRole } from '../types';
import { type TestService, startTestPostgres, startTestRedis } from '@mirune/shared/testing';

/*
 * 切れ目から登録までの結合テスト：本物のPostgres・Redis（testcontainers）、モックのmirakc、
 * coordinatorとencoderの本物のコード。tsreplace・NVEncC・ffmpeg・ffprobeだけ偽物（GPUがないため）。
 */

const NETWORK_ID = 32738;
const SERVICE_ID = 1040;
const MIRAKC_SERVICE_ID = NETWORK_ID * 100000 + SERVICE_ID;
const RECORDER = `ch_${MIRAKC_SERVICE_ID}`;
const RECORD_ID = 1793983367;
const MIN = 60_000;

const fakeBin = (name: string) =>
  fileURLToPath(new URL(`../../testing/fake-bin/${name}`, import.meta.url));
const migrationsFolder = fileURLToPath(
  new URL('../../../../../packages/shared/src/db/migrations', import.meta.url),
);

const probe = (over: { codec: string; fps: string; duration: number }) =>
  JSON.stringify({
    streams: [
      {
        index: 0,
        id: '0x111',
        codec_type: 'video',
        codec_name: over.codec,
        width: 1440,
        height: 1080,
        avg_frame_rate: over.fps,
      },
      { index: 1, id: '0x112', codec_type: 'audio', codec_name: 'aac' },
    ],
    format: { duration: String(over.duration) },
  });

let pg: TestService;
let redisContainer: TestService;
let database: ReturnType<typeof createDb>;
let db: Database;
let redisUrl: string;
let mirakcUrl: string;
const mock = new MockMirakc();
let root: string;
let coordinator: Coordinator | undefined;
let queues: MiruneQueues;
let encoder: RunningRole | undefined;
const saved: Record<string, string | undefined> = {};
const source = buildTs({ videoPackets: 600, audioPackets: 150, dataPackets: 80, teiAt: [7] });

function fake(env: Record<string, string>) {
  for (const [key, value] of Object.entries(env)) {
    saved[key] ??= process.env[key];
    process.env[key] = value;
  }
}

/** 放送の番号から番組の番号（Miruneが振る連番）を引く */
async function programRowId(broadcastId: number): Promise<number> {
  const [row] = await db
    .select({ id: programs.id })
    .from(programs)
    .where(eq(programs.mirakcProgramId, broadcastId));
  if (row === undefined) throw new Error('番組の行がない');
  return row.id;
}

async function until<T>(check: () => Promise<T | false | undefined>, what: string): Promise<T> {
  const limit = Date.now() + 30_000;
  for (;;) {
    const value = await check();
    if (value !== false && value !== undefined) return value;
    if (Date.now() > limit) throw new Error(`待っても起きなかった：${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const converted = async () =>
  (
    await db
      .select()
      .from(programMedia)
      .where(eq(programMedia.kind, 'converted'))
      .orderBy(asc(programMedia.id))
  )[0];

/** 終わった記録が1つあるモックにして、coordinatorを起動する */
async function startCoordinator() {
  const t0 = Date.now() - 90 * MIN;
  mock.addRecorder({
    name: RECORDER,
    serviceId: SERVICE_ID,
    networkId: NETWORK_ID,
    mirakcServiceId: MIRAKC_SERVICE_ID,
    records: [
      {
        id: RECORD_ID,
        startTime: t0 + 1_000,
        duration: 59 * MIN,
        size: source.length,
        recording: false,
        program: {
          id: NETWORK_ID * 10 ** 10 + SERVICE_ID * 10 ** 5 + 10752,
          eventId: 10752,
          serviceId: SERVICE_ID,
          networkId: NETWORK_ID,
          startAt: t0,
          duration: 60 * MIN,
          name: 'バズリズム０２',
        },
      },
    ],
  });
  mock.streams.set(`${RECORDER}/${RECORD_ID}`, source);

  coordinator = createCoordinator({
    databaseUrl: pg.url,
    redisUrl,
    mirakcABaseUrl: mirakcUrl,
    archiveRoot: join(root, 'archive'),
    workerName: 'test',
    log: pino({ level: 'silent' }),
    timings: {
      reconcileIntervalMs: 3_600_000,
      epgIntervalMs: 3_600_000,
      reconcileDebounceMs: 30,
      sseBackoffMinMs: 30,
      lockTtlMs: 3_000,
    },
    // 自動削除の空き容量の確認は、実際のファイルシステムを測ってused_bytesを書き換える。
    // このテストは登録で積み上げたused_bytesを確かめるので、容量を測らせない
    retention: { measure: () => Promise.resolve({ capacity: null, source: 'unavailable' }) },
  });
  await coordinator.whenActive();
}

async function startEncoderRole(
  env: Record<string, string> = {},
  /** 確認の間隔（設定の変更を試験の中ですぐ拾いたいときに短くする） */
  timings: { pollMs?: number; settingsRefreshMs?: number; cancelPollMs?: number } = {},
  gpuGuard?: GpuGuard,
) {
  encoder = await startEncoder(
    {
      env: loadEnv('worker', {
        REDIS_URL: redisUrl,
        MIRUNE_ROLES: 'encoder',
        MIRUNE_BIN_TSREPLACE: fakeBin('tsreplace'),
        MIRUNE_BIN_NVENCC: fakeBin('nvencc'),
        MIRUNE_BIN_FFMPEG: fakeBin('ffmpeg'),
        MIRUNE_BIN_FFPROBE: fakeBin('ffprobe'),
        MIRUNE_WORK_DIR: join(root, 'work'),
        MIRUNE_LOG_DIR: join(root, 'logs'),
        MIRUNE_ARCHIVE_ROOT: join(root, 'archive'),
        MIRUNE_CONVERT_BACKOFF_BASE_MS: '50',
        ...env,
      }),
      workerName: 'test-encoder',
      log: pino({ level: 'silent' }),
      gpuGuard,
    },
    timings,
  );
}

/** coordinatorとencoderの両方 */
async function start(env: Record<string, string> = {}) {
  await startCoordinator();
  await startEncoderRole(env);
}

beforeAll(async () => {
  [pg, redisContainer] = await Promise.all([startTestPostgres(), startTestRedis()]);
  redisUrl = redisContainer.url;
  database = createDb(pg.url, { max: 5 });
  db = database.db;
  await runMigrations(db, migrationsFolder);
  await seed(db);
  mirakcUrl = await mock.start();
  queues = createQueues(createRedisConnection(redisUrl));
}, 240_000);

afterAll(async () => {
  await queues.close();
  await mock.stop();
  await database.close();
  await Promise.all([pg.stop(), redisContainer.stop()]);
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
}, 60_000);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mirune-encoder-'));
  await mkdir(join(root, 'archive', 'main'), { recursive: true });
  mock.reset();
  mock.connections = 0;
  await db.execute(
    sql`truncate table jobs, channel_health, notifications, keeps, series_rules, program_media, programs, series, channels, storages restart identity cascade`,
  );
  await db.insert(storages).values([
    { name: 'ring', kind: 'ring', path: '/srv/mirune/ring/test' },
    { name: 'archive', kind: 'archive', path: join(root, 'archive', 'main'), totalBytes: 10 ** 12 },
  ]);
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
  const redis = createRedisConnection(redisUrl);
  await redis.flushdb();
  await redis.quit();
  fake({
    FAKE_LOG: join(root, 'fake.log'),
    FAKE_TSREPLACE: 'ok',
    FAKE_TSREPLACE_KEEP_TEI: '0',
    FAKE_FFPROBE_SRC: probe({ codec: 'mpeg2video', fps: '30000/1001', duration: 3540.3 }),
    FAKE_FFPROBE_OUT: probe({ codec: 'hevc', fps: '60000/1001', duration: 3540.2 }),
    FAKE_FFMPEG_THUMB_FAIL: '0',
    FAKE_FFMPEG_ERRORS: '0',
    FAKE_ENCODER_READ_FAIL: '',
    FAKE_ENCODER_GPU_LOST: '',
  });
});

afterEach(async () => {
  await encoder?.stop();
  await coordinator?.stop();
  encoder = undefined;
  coordinator = undefined;
  await rm(root, { recursive: true, force: true });
});

describe('切れ目から登録まで', () => {
  it('記録がまだ書かれている間は「あとで」にして、試行回数を使わない', async () => {
    await startCoordinator();
    await until(
      async () => ((await converted())?.status === 'queued' ? true : undefined),
      '変換の行',
    );
    // encoderが取る前に、記録がまた書かれている状態にする（mirakcの再起動のあとなど）
    const record = mock.recorders.get(RECORDER)?.records[0];
    if (record !== undefined) record.recording = true;
    await startEncoderRole();

    const media = await converted();
    await until(async () => {
      const [history] = await db
        .select()
        .from(jobs)
        .where(eq(jobs.mediaId, media?.id ?? 0));
      const delayed = await queues.convert.getDelayedCount();
      // 積んだ直後の行もstateはqueued。始まった（attempt = 1）あとで、あとに回された印を待つ
      return delayed === 1 && history?.state === 'queued' && history.attempt === 1
        ? history
        : undefined;
    }, 'あとに回された');
    const [history] = await db
      .select()
      .from(jobs)
      .where(eq(jobs.mediaId, media?.id ?? 0));
    expect(history?.attempt).toBe(1);
    expect((await converted())?.status).toBe('queued');
    const job = await queues.convert.getJob(`convert-${media?.id}`);
    expect(job?.attemptsMade).toBe(0);
  });

  it('GPUを見失って止まった変換は、失敗と数えずに待ちに戻し、workerの立て直しを頼む（変換の失敗の通知は出さない）', async () => {
    await startCoordinator();
    await until(
      async () => ((await converted())?.status === 'queued' ? true : undefined),
      '変換の行',
    );
    fake({ FAKE_ENCODER_GPU_LOST: '1' });
    const requestRestart = vi.fn();
    const history: number[] = [];
    const guard = new GpuGuard({
      workerName: 'test-encoder',
      store: {
        loadRestarts: () => Promise.resolve([...history]),
        saveRestarts: (next) => {
          history.splice(0, history.length, ...next);
          return Promise.resolve();
        },
        pushAlert: () => Promise.resolve(),
      },
      requestRestart,
      log: pino({ level: 'silent' }),
    });
    await startEncoderRole({}, {}, guard);

    await until(
      () => Promise.resolve(requestRestart.mock.calls.length > 0 ? true : undefined),
      '立て直しの依頼',
    );
    await until(
      async () => ((await queues.convert.getDelayedCount()) === 1 ? true : undefined),
      '待ちに戻った',
    );
    const media = await converted();
    const job = await queues.convert.getJob(`convert-${media?.id}`);
    // 試行の回数を使わず、失敗にもならない
    expect(job?.attemptsMade).toBe(0);
    expect(await queues.convert.getFailedCount()).toBe(0);
    expect((await converted())?.status).not.toBe('failed');
    expect(history).toHaveLength(1);
    expect(guard.state).toBe('recovering');
    expect(
      await db.select().from(notifications).where(eq(notifications.kind, 'convert_failed')),
    ).toHaveLength(0);
  });

  it('記録がリングから消えていたら、再試行せず1回でfailedにする', async () => {
    await startCoordinator();
    await until(
      async () => ((await converted())?.status === 'queued' ? true : undefined),
      '変換の行',
    );
    const recorder = mock.recorders.get(RECORDER);
    if (recorder !== undefined) recorder.records = [];
    await startEncoderRole();

    const failed = await until(async () => {
      const row = await converted();
      return row?.status === 'failed' ? row : undefined;
    }, 'failed');
    const [history] = await db.select().from(jobs).where(eq(jobs.mediaId, failed.id));
    expect(history).toMatchObject({ state: 'failed', attempt: 1 });
    expect(history?.error).toContain('上書きされた');
    // 通知は、行がfailedになったあとに記録される（読み込みが重いと少し遅れる）
    const note = await until(async () => {
      const [found] = await db
        .select()
        .from(notifications)
        .where(eq(notifications.kind, 'convert_failed'));
      return found;
    }, '変換の失敗の通知');
    expect(note).toBeDefined();
  });

  it('暗号を解けていない録画は、変換に進まず再試行もせず1回でfailedにし、専用の通知を出す（変換の失敗の通知は出さない）', async () => {
    await startCoordinator();
    await until(
      async () => ((await converted())?.status === 'queued' ? true : undefined),
      '変換の行',
    );
    // 復号に失敗したまま録られた録画（映像の先頭がすべて暗号のまま）に差し替える
    const scrambled = buildTs({
      videoPackets: 800,
      audioPackets: 200,
      dataPackets: 80,
      scrambledVideo: true,
    });
    mock.streams.set(`${RECORDER}/${RECORD_ID}`, scrambled);
    const record = mock.recorders.get(RECORDER)?.records[0];
    if (record !== undefined) record.size = scrambled.length;
    await startEncoderRole();

    const failed = await until(async () => {
      const row = await converted();
      return row?.status === 'failed' ? row : undefined;
    }, 'failed');
    const [history] = await db.select().from(jobs).where(eq(jobs.mediaId, failed.id));
    expect(history).toMatchObject({ state: 'failed', attempt: 1 });
    expect(history?.error).toContain('録画の暗号を解けていない');
    const note = await until(async () => {
      const [found] = await db
        .select()
        .from(notifications)
        .where(eq(notifications.kind, 'undecoded_recording'));
      return found;
    }, '暗号を解けていない録画の通知');
    expect(note.severity).toBe('error');
    expect(note.message).toBe(
      '録画の暗号を解除できていません。カードリーダーとカードを確認してください。',
    );
    expect(
      await db.select().from(notifications).where(eq(notifications.kind, 'convert_failed')),
    ).toHaveLength(0);
    // 変換の道具は、起動時のバージョンの確認のほかは呼ばれていない
    const log = existsSync(join(root, 'fake.log'))
      ? readFileSync(join(root, 'fake.log'), 'utf8')
      : '';
    const encodes = log
      .split('\n')
      .filter((line) => /"tool":"(tsreplace|nvencc)"/.test(line) && !line.includes('--version'));
    expect(encodes).toEqual([]);
  });

  it('終わった番組が変換され、置き場に置かれてreadyになる', async () => {
    await start();
    const ready = await until(async () => {
      const row = await converted();
      return row?.status === 'ready' ? row : undefined;
    }, 'ready');

    expect(ready.path?.startsWith(join(root, 'archive', 'main', '日テレ１'))).toBe(true);
    expect(existsSync(ready.path ?? '')).toBe(true);
    expect(existsSync((ready.path ?? '').replace(/\.ts$/, '.jpg'))).toBe(true);
    expect(ready).toMatchObject({
      sourceTei: 1,
      sourceCcErrors: expect.any(Number) as number,
      profileId: expect.any(Number) as number,
    });
    expect(ready.expiresAt).not.toBeNull();

    const [history] = await db.select().from(jobs).where(eq(jobs.mediaId, ready.id));
    expect(history).toMatchObject({ state: 'completed', attempt: 1 });
    expect(history?.metrics).toMatchObject({ mode: 'batch', encoder: 'nvenc' });
    const [archive] = await db.select().from(storages).where(eq(storages.kind, 'archive'));
    expect(Number(archive?.usedBytes)).toBe(ready.sizeBytes);

    // 変換の呼び出しは一括（-e）だった
    const invocations = readFileSync(join(root, 'fake.log'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { tool: string; argv: string[] });
    expect(
      invocations.find((i) => i.tool === 'tsreplace' && i.argv.includes('-i'))?.argv,
    ).toContain('-e');
    // 作業フォルダーは、readyになったあとに消える
    await until(
      () => Promise.resolve(existsSync(join(root, 'work', String(ready.id))) ? undefined : true),
      '作業フォルダーの削除',
    );
  });

  it('一括が2回失敗したら、最後の試行は写す形の2段階に切り替わって通る', async () => {
    fake({ FAKE_TSREPLACE: 'fail-batch' });
    await start();
    const ready = await until(async () => {
      const row = await converted();
      return row?.status === 'ready' ? row : undefined;
    }, 'ready');
    const [history] = await db.select().from(jobs).where(eq(jobs.mediaId, ready.id));
    expect(history).toMatchObject({ state: 'completed' });
    expect(history?.metrics).toMatchObject({ mode: 'two-stage', attempt: 3, directRead: false });
    expect(history?.error).toBeNull();
  });

  it('NVDEC（avhw）の読み取りで止まったら、再試行はCPU（avsw）で読んで通る', async () => {
    fake({ FAKE_ENCODER_READ_FAIL: 'avhw' });
    await start();
    const ready = await until(async () => {
      const row = await converted();
      return row?.status === 'ready' ? row : undefined;
    }, 'ready');
    const [history] = await db.select().from(jobs).where(eq(jobs.mediaId, ready.id));
    expect(history).toMatchObject({ state: 'completed', error: null });
    expect(history?.metrics).toMatchObject({ attempt: 2, decoder: 'avsw' });
    const log = readFileSync(join(root, 'logs', 'jobs', `convert-${ready.id}.log`), 'utf8');
    expect(log).toContain('Error in reader');
    expect(log).toContain('CPU（--avsw）で読む');
    // 失敗した1回目は --avswが付かず（avhw）、通った2回目は付く
    const encodes = readFileSync(join(root, 'fake.log'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { tool: string; argv: string[] })
      .filter((i) => i.argv.includes('--vpp-bwdif') || i.argv.join(' ').includes('--vpp-bwdif'));
    expect(encodes.map((i) => i.argv.includes('--avsw'))).toEqual([false, true]);
  });

  it('3回失敗したらfailedになり、通知に記録する', async () => {
    fake({ FAKE_TSREPLACE: 'fail' });
    await start();
    const failed = await until(async () => {
      const row = await converted();
      return row?.status === 'failed' ? row : undefined;
    }, 'failed');
    const [history] = await db.select().from(jobs).where(eq(jobs.mediaId, failed.id));
    expect(history).toMatchObject({ state: 'failed', attempt: 3 });
    expect(history?.error).toContain('tsreplace が失敗した');
    // 通知は、行がfailedになったあとに記録される（読み込みが重いと少し遅れる）
    const note = await until(async () => {
      const [found] = await db
        .select()
        .from(notifications)
        .where(eq(notifications.kind, 'convert_failed'));
      return found;
    }, '変換の失敗の通知');
    expect(note.message).toContain('バズリズム02');
    expect(readFileSync(join(root, 'logs', 'jobs', `convert-${failed.id}.log`), 'utf8')).toContain(
      'tsreplace',
    );
  });

  it('検証に落ちた変換（再生時間のずれ）は置かれず、failedになる', async () => {
    fake({ FAKE_FFPROBE_OUT: probe({ codec: 'hevc', fps: '60000/1001', duration: 3000 }) });
    await start();
    const failed = await until(async () => {
      const row = await converted();
      return row?.status === 'failed' ? row : undefined;
    }, 'failed');
    expect(failed.path).toBeNull();
    const [history] = await db.select().from(jobs).where(eq(jobs.mediaId, failed.id));
    expect(history?.error).toContain('秒ずれている');
  });
});

describe('残した番組の放送画質のコピー（切れ目から、コピー済みまで）', { timeout: 30_000 }, () => {
  const BROADCAST_ID = NETWORK_ID * 10 ** 10 + SERVICE_ID * 10 ** 5 + 10752;
  const broadcast = async () =>
    (
      await db
        .select()
        .from(programMedia)
        .where(
          and(
            eq(programMedia.kind, 'broadcast'),
            eq(programMedia.programId, await programRowId(BROADCAST_ID)),
          ),
        )
    )[0];

  async function keepIt(startDelayMinutes = 0) {
    // 試験は、残してすぐ始める（ふだんは5分待つ）
    await writeSetting(db, 'keep_copy.start_delay_minutes', startDelayMinutes);
    const [user] = await db
      .insert(users)
      .values({ login: 'keeper@example.com', displayName: '残す人' })
      .onConflictDoNothing()
      .returning();
    const userId =
      user?.id ??
      (await db.select().from(users).where(eq(users.login, 'keeper@example.com')))[0]?.id;
    if (userId === undefined) throw new Error('準備に失敗した');
    return insertKeep(db, { programId: await programRowId(BROADCAST_ID), userId });
  }

  it('残した番組の、録画が終わった放送画質がarchiveにコピーされ、copiedになる（コピーはリングの記録とバイトが一致）', async () => {
    await start();
    await until(
      async () => ((await broadcast())?.status === 'available' ? true : undefined),
      '放送画質の行',
    );
    // 放送画質が残っている番組を残す → コピー待ち
    expect((await keepIt()).broadcastCopy).toBe('pending');
    await queues.reconcile.add('reconcile', { recorder: null }, { jobId: 'test-after-keep' });

    const copied = await until(async () => {
      const row = await broadcast();
      return row?.status === 'copied' ? row : undefined;
    }, 'コピー済み');
    expect(copied.path?.startsWith(join(root, 'archive', 'main', '日テレ１'))).toBe(true);
    expect(copied.path).toMatch(/-broadcast\.ts$/);
    expect(readFileSync(copied.path ?? '').equals(source)).toBe(true);
    expect(copied.sizeBytes).toBe(source.length);
    expect(copied.expiresAt).not.toBeNull();
    const [keep] = await db
      .select()
      .from(keeps)
      .where(eq(keeps.programId, await programRowId(BROADCAST_ID)));
    expect(keep).toMatchObject({ keepBroadcast: true, broadcastCopy: 'copied' });
    const [history] = await db
      .select()
      .from(jobs)
      .where(and(eq(jobs.mediaId, copied.id), eq(jobs.kind, 'keep_copy')));
    expect(history).toMatchObject({ state: 'completed' });
    // 変換済みの番組も、同じ録画から別のファイルで作られる
    const ready = await until(async () => {
      const row = await converted();
      return row?.status === 'ready' ? row : undefined;
    }, 'ready');
    expect(ready.path).not.toBe(copied.path);
  });

  it('コピーする前に記録がリングから消えていたら、再試行せず諦めて、番組は「残せなかった」になる', async () => {
    await start();
    await until(
      async () => ((await broadcast())?.status === 'available' ? true : undefined),
      '放送画質の行',
    );
    // 残してから待つ時間（ふだんの5分）を置く。待たないと、記録が消える前に走った突き合わせがコピーを積み、先にコピーが済んでしまう。
    // 残す前に消すのも、そのあいだの突き合わせが「残した時点で上書き済み」にしてしまうのでできない
    await keepIt(5);
    // 記録が上書きされた（APIからも消え、あとの番組の記録だけが残る。一覧が0件のときは、0件が続くまで上書きとみなさない）
    const recorder = mock.recorders.get(RECORDER);
    const old = recorder?.records[0];
    if (recorder !== undefined && old !== undefined) {
      recorder.records = [
        {
          ...old,
          id: RECORD_ID + 1,
          startTime: old.startTime + 60 * MIN,
          recording: true,
          program: {
            ...old.program,
            id: old.program.id + 1,
            eventId: old.program.eventId + 1,
            startAt: (old.program.startAt ?? old.startTime) + 60 * MIN,
            name: '次の番組',
          },
        },
      ];
    }
    await queues.reconcile.add('reconcile', { recorder: null }, { jobId: 'test-after-overwrite' });

    await until(async () => {
      const [keep] = await db
        .select()
        .from(keeps)
        .where(eq(keeps.programId, await programRowId(BROADCAST_ID)));
      return keep?.broadcastCopy === 'missed' ? keep : undefined;
    }, '残せなかった');
    expect((await broadcast())?.status).toBe('overwritten');
    // 通知は、状態が変わったあとに記録される（読み込みが重いと少し遅れる）
    await until(async () => {
      const kinds = (await db.select().from(notifications)).map((n) => n.kind);
      return kinds.includes('keep_copy_missed') ? true : undefined;
    }, '残せなかった番組の通知');
  });
});

describe('変換する時間帯（切れ目から、変換まで）', { timeout: 30_000 }, () => {
  const BROADCAST_ID = NETWORK_ID * 10 ** 10 + SERVICE_ID * 10 ** 5 + 10752;
  const FAST = { pollMs: 50, settingsRefreshMs: 50 };

  /** 変換する時間帯をRedisに置く（設定画面が保存したときと同じ形） */
  async function publish(windowStart: number | null, windowEnd: number | null) {
    const redis = createRedisConnection(redisUrl);
    await redis.hset(
      redisKeys.workerSettings('test-encoder'),
      serializeWorkerSettings({
        encodeBackend: 'nvenc',
        streamBackend: 'auto',
        concurrency: 1,
        windowStart,
        windowEnd,
      }),
    );
    await redis.quit();
  }

  /** 今の日本時間の時を含まない、2時間の時間帯 */
  const outsideNow = (): [number, number] => {
    const hour = jstHourOf(new Date());
    return [(hour + 3) % 24, (hour + 5) % 24];
  };

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('時間帯の外では、急ぎでない変換を始めない。時間帯を広げると始まる', async () => {
    const [start, end] = outsideNow();
    await publish(start, end);
    await startCoordinator();
    await until(
      async () => ((await converted())?.status === 'queued' ? true : undefined),
      '変換の行',
    );
    await startEncoderRole({}, FAST);

    // 数秒たっても取られず、待ちのまま
    await sleep(1_500);
    expect((await converted())?.status).toBe('queued');
    // 優先度つきのジョブはprioritizedに入る
    expect(
      (await queues.convert.getWaitingCount()) + (await queues.convert.getPrioritizedCount()),
    ).toBe(1);
    expect((await queues.convert.getActiveCount()) + (await queues.convert.getDelayedCount())).toBe(
      0,
    );
    const [history] = await db.select().from(jobs);
    expect(history).toMatchObject({ state: 'queued', attempt: 0 });

    // 常時に直すと、設定の読み直しで取りにいく
    await publish(null, null);
    const ready = await until(async () => {
      const row = await converted();
      return row?.status === 'ready' ? row : undefined;
    }, 'ready');
    expect(existsSync(ready.path ?? '')).toBe(true);
  });

  it('時間帯の外でも、残した番組（convert-urgent）は変換する', async () => {
    const [start, end] = outsideNow();
    await publish(start, end);
    await startCoordinator();
    await until(
      async () => ((await converted())?.status === 'queued' ? true : undefined),
      '変換の行',
    );
    // 残す → 突き合わせがconvert-urgentに移す
    await db
      .insert(users)
      .values({ login: 'keeper@example.com', displayName: '残す人' })
      .onConflictDoNothing();
    const [user] = await db.select().from(users).where(eq(users.login, 'keeper@example.com'));
    if (user === undefined) throw new Error('準備に失敗した');
    await insertKeep(db, { programId: await programRowId(BROADCAST_ID), userId: user.id });
    await queues.reconcile.add('reconcile', { recorder: null }, { jobId: 'test-after-keep' });
    await until(
      async () =>
        (await queues.convertUrgent.getWaitingCount()) +
          (await queues.convertUrgent.getPrioritizedCount()) ===
        1
          ? true
          : undefined,
      'urgentに移った',
    );
    await startEncoderRole({}, FAST);

    const ready = await until(async () => {
      const row = await converted();
      return row?.status === 'ready' ? row : undefined;
    }, 'ready');
    expect(existsSync(ready.path ?? '')).toBe(true);
  });

  it('時間帯の外で起動して、時間帯が終わっていても、止めるときに詰まらない', async () => {
    const [start, end] = outsideNow();
    await publish(start, end);
    await startEncoderRole({}, FAST);
    await sleep(300);
    await encoder?.stop();
    encoder = undefined;
  });
});

describe(
  'エンコーダーの選び方（設定から、変換まで。docs/design/encoders.md §5.2）',
  { timeout: 30_000 },
  () => {
    const FAST = { pollMs: 50, settingsRefreshMs: 50 };
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const NO_NVENC = { MIRUNE_BIN_NVENCC: '/nonexistent/nvencc' };

    async function publish(encodeBackend: 'auto' | 'nvenc' | 'software') {
      const redis = createRedisConnection(redisUrl);
      await redis.hset(
        redisKeys.workerSettings('test-encoder'),
        serializeWorkerSettings({
          encodeBackend,
          streamBackend: 'auto',
          concurrency: 1,
          windowStart: null,
          windowEnd: null,
        }),
      );
      await redis.quit();
    }

    const invocations = () =>
      readFileSync(join(root, 'fake.log'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { tool: string; argv: string[] });

    it('ソフトウェアを選ぶと、NVEncCのないマシンでもffmpeg（libx265）で変換する', async () => {
      await publish('software');
      await startCoordinator();
      await until(
        async () => ((await converted())?.status === 'queued' ? true : undefined),
        '変換の行',
      );
      await startEncoderRole(NO_NVENC, FAST);
      const ready = await until(async () => {
        const row = await converted();
        return row?.status === 'ready' ? row : undefined;
      }, 'ready');
      const [history] = await db.select().from(jobs).where(eq(jobs.mediaId, ready.id));
      expect(history?.metrics).toMatchObject({ encoder: 'software', decoder: 'software' });
      const tsreplace = invocations().find((i) => i.tool === 'tsreplace' && i.argv.includes('-e'));
      expect(tsreplace?.argv).toContain('libx265');
      expect(invocations().some((i) => i.tool === 'nvencc')).toBe(false);
    });

    it('自動でNVEncCが見つからなければ、ソフトウェアがあっても変換を始めない。ソフトウェアに替えると始まる', async () => {
      await publish('auto');
      await startCoordinator();
      await until(
        async () => ((await converted())?.status === 'queued' ? true : undefined),
        '変換の行',
      );
      await startEncoderRole(NO_NVENC, FAST);

      await sleep(1_500);
      expect((await converted())?.status).toBe('queued');
      expect(
        (await queues.convert.getActiveCount()) + (await queues.convert.getDelayedCount()),
      ).toBe(0);
      const [history] = await db.select().from(jobs);
      expect(history).toMatchObject({ state: 'queued', attempt: 0 });

      await publish('software');
      const ready = await until(async () => {
        const row = await converted();
        return row?.status === 'ready' ? row : undefined;
      }, 'ready');
      expect(existsSync(ready.path ?? '')).toBe(true);
    });

    it('名前で選んだエンコーダー（NVENC）がこのマシンで使えなければ、始めない', async () => {
      await publish('nvenc');
      await startCoordinator();
      await until(
        async () => ((await converted())?.status === 'queued' ? true : undefined),
        '変換の行',
      );
      await startEncoderRole(NO_NVENC, FAST);
      await sleep(1_000);
      expect((await converted())?.status).toBe('queued');
      expect(invocations().some((i) => i.tool === 'tsreplace' && i.argv.includes('-e'))).toBe(
        false,
      );
    });
  },
);

describe('変換の取り消し（画面の操作から、止まるまで）', { timeout: 60_000 }, () => {
  const pidFile = () => join(root, 'pids');
  const pids = (): number[] =>
    existsSync(pidFile())
      ? readFileSync(pidFile(), 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => Number(line))
      : [];
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const tsreplaceRuns = (): number =>
    existsSync(join(root, 'fake.log'))
      ? readFileSync(join(root, 'fake.log'), 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { tool: string; argv: string[] })
          .filter((i) => i.tool === 'tsreplace' && i.argv.includes('-i')).length
      : 0;

  /** 画面の「変換を取り消す」と同じ変更（webのcancelConvert）と、突き合わせの合図（signalReconcile）、止める合図 */
  async function cancelLikeWeb(mediaId: number, options: { signalKey: boolean }) {
    await db.update(programMedia).set({ status: 'cancelled' }).where(eq(programMedia.id, mediaId));
    await db
      .update(jobs)
      .set({ state: 'cancelled', finishedAt: new Date(), metrics: null })
      .where(and(eq(jobs.mediaId, mediaId), sql`${jobs.state} in ('queued', 'active')`));
    if (options.signalKey) {
      const redis = createRedisConnection(redisUrl);
      await redis.set(redisKeys.convertCancel(mediaId), '1', 'EX', 3600);
      await redis.quit();
    }
    await queues.reconcile.add(
      'reconcile',
      { recorder: null },
      { jobId: jobIds.reconcile(null), delay: 50 },
    );
  }
  /**
   * 突き合わせの合図を出しながら、条件を待つ。同じIDの合図が待っていると新しい合図は弾かれ、その待っていた合図は
   * 取り消しの前に積まれたものかもしれない（本番は5分ごとの突き合わせが保険）。テストでは合図を繰り返す
   */
  const reconcileUntil = async <T>(check: () => Promise<T | false | undefined>, what: string) =>
    until(async () => {
      await queues.reconcile.add(
        'reconcile',
        { recorder: null },
        { jobId: jobIds.reconcile(null), delay: 50 },
      );
      return check();
    }, what);
  const restartLikeWeb = async (mediaId: number) => {
    await db.update(programMedia).set({ status: 'queued' }).where(eq(programMedia.id, mediaId));
    await queues.reconcile.add(
      'reconcile',
      { recorder: null },
      { jobId: jobIds.reconcile(null), delay: 50 },
    );
  };
  const convertJobs = async () => [
    ...(await queues.convert.getJobs(['waiting', 'prioritized', 'delayed', 'active'])),
    ...(await queues.convertUrgent.getJobs(['waiting', 'prioritized', 'delayed', 'active'])),
  ];

  beforeEach(() => {
    fake({ FAKE_IGNORE_TERM: '0' });
  });
  afterEach(() => {
    for (const pid of pids()) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // すでにない
      }
    }
  });

  it('変換中に取り消すと、外部コマンドが終わり、作業領域が消え、失敗にも再試行にも数えられない', async () => {
    fake({ FAKE_TSREPLACE: 'hang', FAKE_PID_FILE: pidFile() });
    await startCoordinator();
    await startEncoderRole({}, { cancelPollMs: 100 });
    const encoding = await until(async () => {
      const row = await converted();
      return row?.status === 'encoding' && pids().length === 2 ? row : undefined;
    }, '変換の道具が動き出した');
    expect(existsSync(join(root, 'work', String(encoding.id), 'src.ts'))).toBe(true);
    expect(pids().every(alive)).toBe(true);

    await cancelLikeWeb(encoding.id, { signalKey: false });

    // coordinatorの突き合わせが止める合図を置き、encoderが気づいて止める
    await reconcileUntil(
      () => Promise.resolve(pids().every((pid) => !alive(pid)) ? true : undefined),
      'プロセスが終わった',
    );
    await until(
      () => Promise.resolve(existsSync(join(root, 'work', String(encoding.id))) ? undefined : true),
      '作業領域が消えた',
    );
    // 状態が完了になったあとで取り直す。先に取ったJobの値は、完了の前（returnvalueがnull）のままのことがある
    const job = await until(async () => {
      const found = await queues.convert.getJob(`convert-${encoding.id}`);
      if (found === undefined || (await found.getState()) !== 'completed') return undefined;
      return queues.convert.getJob(`convert-${encoding.id}`);
    }, 'ジョブが完了（取り消し）で終わった');
    expect(job.returnvalue).toEqual({ cancelled: true });

    // バックオフ（50 ms）よりずっと長く待っても、やり直されない・失敗にならない・登録されない
    await sleep(1_500);
    expect(tsreplaceRuns()).toBe(1);
    expect((await converted())?.status).toBe('cancelled');
    const history = await db.select().from(jobs).where(eq(jobs.mediaId, encoding.id));
    expect(history.map((j) => j.state)).toEqual(['cancelled']);
    expect(await db.select().from(notifications)).toEqual([]);
    expect(await queues.registry.getJobCounts('waiting', 'active', 'delayed', 'completed')).toEqual(
      {
        waiting: 0,
        active: 0,
        delayed: 0,
        completed: 0,
      },
    );
    expect(await convertJobs()).toEqual([]);
  });

  it('SIGTERMを聞かない道具でも、猶予のあとで終わらせる（プロセスが残らない）', async () => {
    fake({ FAKE_TSREPLACE: 'hang', FAKE_IGNORE_TERM: '1', FAKE_PID_FILE: pidFile() });
    await startCoordinator();
    await startEncoderRole({}, { cancelPollMs: 100 });
    const encoding = await until(async () => {
      const row = await converted();
      return row?.status === 'encoding' && pids().length === 2 ? row : undefined;
    }, '変換の道具が動き出した');
    await cancelLikeWeb(encoding.id, { signalKey: true });
    await sleep(1_000);
    expect(alive(pids()[0] ?? 0)).toBe(true);
    const limit = Date.now() + 25_000;
    while (!pids().every((pid) => !alive(pid))) {
      if (Date.now() > limit) throw new Error('プロセスが残った');
      await sleep(100);
    }
    // 作業領域の片づけは、道具が終わったあとで行う
    await until(
      () => Promise.resolve(existsSync(join(root, 'work', String(encoding.id))) ? undefined : true),
      '作業領域の片づけ',
    );
  });

  it('変換待ちを取り消すと、キューから取り除かれ、encoderが起動しても変換されない。突き合わせても積み直されない', async () => {
    await startCoordinator();
    const queued = await until(async () => {
      const row = await converted();
      return row?.status === 'queued' && (await convertJobs()).length === 1 ? row : undefined;
    }, '変換待ちの行とジョブ');

    await cancelLikeWeb(queued.id, { signalKey: false });
    await reconcileUntil(
      async () => ((await convertJobs()).length === 0 ? true : undefined),
      'ジョブが取り除かれた',
    );

    // 何度突き合わせても、取り消した行は変換待ちに戻らず、新しい行も作られない
    for (let i = 0; i < 2; i += 1) {
      await queues.reconcile.add(
        'reconcile',
        { recorder: null },
        { jobId: jobIds.reconcile(null), delay: 50 },
      );
      await sleep(600);
    }
    expect(await convertJobs()).toEqual([]);
    expect(
      await db.select().from(programMedia).where(eq(programMedia.kind, 'converted')),
    ).toHaveLength(1);
    expect((await converted())?.status).toBe('cancelled');

    await startEncoderRole({}, { cancelPollMs: 100 });
    await sleep(800);
    expect(tsreplaceRuns()).toBe(0);
    expect((await converted())?.status).toBe('cancelled');
  });

  it('encoderが先に取ってしまった待ちの変換も、止める合図で始めずに終わる', async () => {
    await startCoordinator();
    const queued = await until(async () => {
      const row = await converted();
      return row?.status === 'queued' ? row : undefined;
    }, '変換待ちの行');
    // 合図だけが先に置かれている（取り消した直後で、キューからはまだ取り除かれていない）
    await cancelLikeWeb(queued.id, { signalKey: true });
    await startEncoderRole({}, { cancelPollMs: 100 });
    await sleep(1_000);
    expect(tsreplaceRuns()).toBe(0);
    expect((await converted())?.status).toBe('cancelled');
    expect(await db.select().from(notifications)).toEqual([]);
  });

  it('取り消した変換を待ちに戻すと、積み直されて変換が完了する（前の取り消しの完了ジョブ・合図に邪魔されない）', async () => {
    fake({ FAKE_TSREPLACE: 'hang', FAKE_PID_FILE: pidFile() });
    await startCoordinator();
    await startEncoderRole({}, { cancelPollMs: 100 });
    const encoding = await until(async () => {
      const row = await converted();
      return row?.status === 'encoding' && pids().length === 2 ? row : undefined;
    }, '変換の道具が動き出した');
    await cancelLikeWeb(encoding.id, { signalKey: true });
    await until(async () => {
      const found = await queues.convert.getJob(`convert-${encoding.id}`);
      return found !== undefined && (await found.getState()) === 'completed' ? true : undefined;
    }, '取り消しで終わった');

    // 画面の「変換を始める」：行を待ちに戻す。道具を普通に動くものに戻す
    fake({ FAKE_TSREPLACE: 'ok' });
    await restartLikeWeb(encoding.id);
    const ready = await reconcileUntil(async () => {
      const row = await converted();
      return row?.status === 'ready' ? row : undefined;
    }, 'ready');
    expect(existsSync(ready.path ?? '')).toBe(true);
    // 履歴は、取り消した仕事と、やり直した仕事
    const history = await db
      .select()
      .from(jobs)
      .where(eq(jobs.mediaId, encoding.id))
      .orderBy(asc(jobs.createdAt));
    expect(history.map((j) => j.state)).toEqual(['cancelled', 'completed']);
  });

  it('取り消した変換の結果が（変換が終わる直前に）届いても、登録せず、置かれたファイルを消す', async () => {
    await startCoordinator();
    const queued = await until(async () => {
      const row = await converted();
      return row?.status === 'queued' ? row : undefined;
    }, '変換待ちの行');
    await cancelLikeWeb(queued.id, { signalKey: false });
    await reconcileUntil(
      async () => ((await convertJobs()).length === 0 ? true : undefined),
      'ジョブが取り除かれた',
    );

    const dir = join(root, 'archive', 'main', '日テレ１');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'late.ts');
    await writeFile(file, 'x');
    await writeFile(join(dir, 'late.jpg'), 'x');
    const [archive] = await db.select().from(storages).where(eq(storages.kind, 'archive'));
    await queues.registry.add(
      'registry',
      {
        kind: 'register-converted',
        mediaId: queued.id,
        result: {
          storageId: archive?.id ?? 0,
          path: file,
          sizeBytes: 1,
          durationMs: 1000,
          probe: null,
          sha256: null,
          thumbnailPath: join(dir, 'late.jpg'),
          sourceTei: 0,
          sourceCcErrors: 0,
          metrics: {},
        },
      },
      { jobId: jobIds.registry(queued.id) },
    );
    await until(
      () => Promise.resolve(existsSync(file) ? undefined : true),
      '結果のファイルが消えた',
    );
    expect(existsSync(join(dir, 'late.jpg'))).toBe(false);
    expect((await converted())?.status).toBe('cancelled');
    const [after] = await db.select().from(storages).where(eq(storages.kind, 'archive'));
    expect(Number(after?.usedBytes)).toBe(Number(archive?.usedBytes));
    const registry = await queues.registry.getJob(jobIds.registry(queued.id));
    expect(await registry?.getState()).toBe('completed');
  });
});

describe(
  '更新の合図（変換の受け付けを止める。入れ替えのあいだ、変換を失わない）',
  { timeout: 60_000 },
  () => {
    const FAST = { pollMs: 50, settingsRefreshMs: 50 };
    const BROADCAST_ID = NETWORK_ID * 10 ** 10 + SERVICE_ID * 10 ** 5 + 10752;
    const pidFile = () => join(root, 'pids');
    const pids = (): number[] =>
      existsSync(pidFile())
        ? readFileSync(pidFile(), 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => Number(line))
        : [];
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const drainKey = redisKeys.convertDrain;
    const withRedis = async <T>(
      body: (r: ReturnType<typeof createRedisConnection>) => Promise<T>,
    ) => {
      const redis = createRedisConnection(redisUrl);
      try {
        return await body(redis);
      } finally {
        await redis.quit();
      }
    };
    const queuedConverts = async () =>
      (await queues.convert.getWaitingCount()) + (await queues.convert.getPrioritizedCount());

    beforeEach(() => {
      fake({ FAKE_IGNORE_TERM: '0' });
    });
    afterEach(() => {
      for (const pid of pids()) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // すでにない
        }
      }
    });

    it('合図が置かれたまま起動したencoderは変換を取らず、合図を外すと取り始める', async () => {
      await withRedis((r) => r.set(drainKey, new Date().toISOString(), 'EX', 600));
      await startCoordinator();
      await until(
        async () => ((await converted())?.status === 'queued' ? true : undefined),
        '変換の行',
      );
      await startEncoderRole({}, FAST);

      await sleep(1_500);
      // 合図に対応していることの印（drain --waitが古いバージョンを見分ける）
      expect(await withRedis((r) => r.exists(redisKeys.convertDrainAware('test-encoder')))).toBe(1);
      expect((await converted())?.status).toBe('queued');
      expect(await queuedConverts()).toBe(1);
      expect(
        (await queues.convert.getActiveCount()) + (await queues.convert.getDelayedCount()),
      ).toBe(0);

      await withRedis((r) => r.del(drainKey));
      const ready = await until(async () => {
        const row = await converted();
        return row?.status === 'ready' ? row : undefined;
      }, 'ready');
      expect(existsSync(ready.path ?? '')).toBe(true);
    });

    it('合図が置かれたまま起動しても、残した番組（convert-urgent）は取らない', async () => {
      await withRedis((r) => r.set(drainKey, new Date().toISOString(), 'EX', 600));
      await startCoordinator();
      await until(
        async () => ((await converted())?.status === 'queued' ? true : undefined),
        '変換の行',
      );
      await db
        .insert(users)
        .values({ login: 'keeper@example.com', displayName: '残す人' })
        .onConflictDoNothing();
      const [user] = await db.select().from(users).where(eq(users.login, 'keeper@example.com'));
      if (user === undefined) throw new Error('準備に失敗した');
      await insertKeep(db, { programId: await programRowId(BROADCAST_ID), userId: user.id });
      await queues.reconcile.add('reconcile', { recorder: null }, { jobId: 'test-after-keep' });
      await until(
        async () =>
          (await queues.convertUrgent.getWaitingCount()) +
            (await queues.convertUrgent.getPrioritizedCount()) ===
          1
            ? true
            : undefined,
        'urgentに移った',
      );
      await startEncoderRole({}, FAST);

      await sleep(1_500);
      expect((await converted())?.status).toBe('queued');
      expect(await queues.convertUrgent.getActiveCount()).toBe(0);

      await withRedis((r) => r.del(drainKey));
      const ready = await until(async () => {
        const row = await converted();
        return row?.status === 'ready' ? row : undefined;
      }, 'ready');
      expect(existsSync(ready.path ?? '')).toBe(true);
    });

    it('動いている変換は、合図が置かれても止めない（最後まで走る）', async () => {
      fake({ FAKE_TSREPLACE: 'hang', FAKE_PID_FILE: pidFile() });
      await startCoordinator();
      await startEncoderRole({}, FAST);
      await until(
        () => Promise.resolve(pids().length === 2 ? true : undefined),
        '変換の道具が動き出した',
      );

      await withRedis((r) => r.set(drainKey, new Date().toISOString(), 'EX', 600));
      await sleep(1_000);
      // 道具は動いたまま、ジョブは実行中のまま、失敗にも取り消しにもなっていない
      expect(
        pids().every((pid) => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        }),
      ).toBe(true);
      expect(await queues.convert.getActiveCount()).toBe(1);
      expect((await converted())?.status).toBe('encoding');
    });

    it('workerの停止で中断しても、取り出しが済んだ作業領域は残る（次の試行が取り出しを省ける）', async () => {
      fake({ FAKE_TSREPLACE: 'hang', FAKE_PID_FILE: pidFile() });
      await startCoordinator();
      await startEncoderRole({}, FAST);
      const encoding = await until(async () => {
        const row = await converted();
        return row?.status === 'encoding' && pids().length === 2 ? row : undefined;
      }, '変換の道具が動き出した');
      const work = join(root, 'work', String(encoding.id));
      expect(existsSync(join(work, 'extracted.json'))).toBe(true);

      await encoder?.stop();
      encoder = undefined;
      // 止められたあとも、元のファイルと印が残る
      expect(existsSync(join(work, 'src.ts'))).toBe(true);
      expect(existsSync(join(work, 'extracted.json'))).toBe(true);
    });
  },
);

describe(
  '全録から外した局の録画の変換（convert-ring。リングの置き場が見えるencoderだけが取る）',
  { timeout: 60_000 },
  () => {
    const MEDIA_ID = 4242;
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    /** root/ring/orphan に、記録をリングの途中から始めて折り返す形で置く */
    async function placeRing() {
      const dir = join(root, 'ring', 'orphan');
      await mkdir(dir, { recursive: true });
      const size = source.length;
      const startPos = 188 * 5;
      const ring = Buffer.alloc(size, 0xff);
      for (let i = 0; i < size; i += 1) ring[(startPos + i) % size] = source[i] ?? 0;
      const tsFile = join(dir, 'ch_3273801040.ts-file.1793000000');
      const dataFile = join(dir, 'ch_3273801040.data-file.1793000000');
      await writeFile(tsFile, ring);
      await writeFile(
        dataFile,
        JSON.stringify({ records: { [String(RECORD_ID)]: { start: { pos: startPos } } } }),
      );
      return { tsFile, dataFile };
    }

    const addRingJob = async (files: { tsFile: string; dataFile: string }) =>
      queues.convertRing.add(
        'convert',
        {
          mediaId: MEDIA_ID,
          programId: 1,
          recorder: RECORDER,
          recordId: RECORD_ID,
          source: {
            kind: 'ring',
            ...files,
            recordId: RECORD_ID,
            expectedSizeBytes: source.length,
          },
          mirakcABaseUrl: mirakcUrl,
          expectedSizeBytes: source.length,
          expectedDurationMs: 3_540_000,
          profileSnapshot: {
            id: 1,
            name: 'その他',
            fpsMode: 'cfr60',
            deinterlace: 'bwdif',
            qualityParams: { high: { qvbr: 32 }, standard: { qvbr: 36 }, long: { qvbr: 40 } },
            extraArgs: [],
          },
          quality: 'standard',
          targetStorage: { id: 2, path: join(root, 'archive', 'main') },
          targetRelPath: '日テレ１/2026/11/1-ring.ts',
          channelLabel: '日テレ１',
          attempt: 0,
        },
        { jobId: jobIds.convert(MEDIA_ID) },
      );

    it('リングの置き場が見えるencoderは、convert-ringのジョブを取って変換し、登録を依頼する（mirakcのrecords APIは使わない）', async () => {
      const files = await placeRing();
      await startEncoderRole({ MIRUNE_RING_ROOT: join(root, 'ring') }, { pollMs: 50 });
      await addRingJob(files);

      const registered = await until(
        async () => (await queues.registry.getJob(jobIds.registry(MEDIA_ID))) ?? undefined,
        '登録の依頼',
      );
      expect(registered.data).toMatchObject({ kind: 'register-converted', mediaId: MEDIA_ID });
      expect(existsSync(join(root, 'archive', 'main', '日テレ１/2026/11/1-ring.ts'))).toBe(true);
      expect(mock.connections).toBe(0);
    });

    it('リングの置き場が見えないencoder（変換マシンを追加した構成の追加のencoder）は、convert-ringのジョブを取らない', async () => {
      const files = await placeRing();
      await startEncoderRole({ MIRUNE_RING_ROOT: join(root, 'no-such-ring') }, { pollMs: 50 });
      const job = await addRingJob(files);

      await sleep(1_500);
      expect(await job.getState()).not.toBe('active');
      expect(await job.getState()).not.toBe('completed');
      expect(await queues.registry.getJob(jobIds.registry(MEDIA_ID))).toBeUndefined();
    });
  },
);
