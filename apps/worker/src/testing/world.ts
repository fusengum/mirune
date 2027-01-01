import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Redis } from 'ioredis';
import { type Logger, pino } from 'pino';
import { sql } from 'drizzle-orm';
import {
  type Database,
  channels,
  createDb,
  ensureTimeshiftRecording,
  programMedia,
  programs,
  runMigrations,
  seed,
  settings,
  storages,
} from '@mirune/shared/db';
import { createMirakcClient } from '@mirune/shared/mirakc';
import { type MiruneQueues, createQueues, createRedisConnection } from '@mirune/shared/queue';
import type { Deps } from '../roles/coordinator/deps';
import { type TestService, startTestPostgres, startTestRedis } from '@mirune/shared/testing';

/*
 * 自動削除と通知の結合テスト用の環境：本物のPostgres・Redisと、実ファイルを置く一時ディレクトリ。
 * Postgres・Redisは@mirune/shared/testingが用意する（手元はtestcontainers、CIはservicesのPostgres・Redisを
 * 環境変数MIRUNE_TEST_DATABASE_URL・MIRUNE_TEST_REDIS_URLで渡す）。pnpm test:integrationで動かす。
 * RedisはCIではほかの試験と番号を分けて共有するので、空にするのはFLUSHDB（FLUSHALLは使わない）。
 */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

export const DAY = 86_400_000;
export const GB = 1_000_000_000;

export interface World {
  db: Database;
  redis: Redis;
  queues: MiruneQueues;
  redisUrl: string;
  databaseUrl: string;
  /** 一時ディレクトリの根。この下にarchive・ring・outsideを作る */
  base: string;
  archiveRoot: string;
  ringRoot: string;
  outsideRoot: string;
  /** 保存先（archive）のディレクトリ。archiveRootの下 */
  storageDir: string;
  channelId: number;
  archiveId: number;
  ringId: number;
  deps: (overrides?: Partial<Deps>) => Deps;
  logs: string[];
  reset: () => Promise<void>;
  /** 変換版（ready）を1つ作る。ファイル（本体と .jpg）も実際に置く */
  addConverted: (options?: ConvertedOptions) => Promise<ConvertedFixture>;
  stop: () => Promise<void>;
}

export interface ConvertedOptions {
  name?: string;
  quality?: 'high' | 'standard' | 'long';
  sizeBytes?: number;
  recordedFrom?: Date;
  expiresAt?: Date | null;
  /** 本体のファイルを作らない（すでにない） */
  withoutFile?: boolean;
  /** 本体を置く場所（既定は保存先の下）。置き場の外を指す行を作るのに使う */
  path?: string;
  status?: 'ready' | 'queued' | 'failed' | 'extracting' | 'encoding' | 'verifying';
  storageId?: number;
  /** 作る放送画質の行の上書き見込み（指定するとbroadcastの行も作る） */
  overwriteAt?: Date;
  broadcastStatus?: 'available' | 'recording';
}

export interface ConvertedFixture {
  mediaId: number;
  programId: number;
  path: string;
  thumbnailPath: string;
}

let sequence = 1;

export async function startWorld(): Promise<World> {
  const [pg, redisContainer]: [TestService, TestService] = await Promise.all([
    startTestPostgres(),
    startTestRedis(),
  ]);
  const databaseUrl = pg.url;
  const redisUrl = redisContainer.url;
  const handle = createDb(databaseUrl, { max: 8 });
  const { db } = handle;
  await runMigrations(db, migrationsFolder);
  await seed(db);

  const base = await realpath(await mkdtemp(join(tmpdir(), 'mirune-world-')));
  const archiveRoot = join(base, 'archive');
  const ringRoot = join(base, 'ring');
  const outsideRoot = join(base, 'outside');
  const storageDir = join(archiveRoot, 'server1');
  await Promise.all([
    mkdir(storageDir, { recursive: true }),
    mkdir(join(ringRoot, 'server1'), { recursive: true }),
    mkdir(outsideRoot, { recursive: true }),
  ]);

  const redis = createRedisConnection(redisUrl);
  const queues = createQueues(redis);
  const logs: string[] = [];
  const log: Logger = pino(
    { level: 'debug' },
    {
      write: (line: string) => {
        logs.push(line);
      },
    },
  );

  const [ring, archive] = await db
    .insert(storages)
    .values([
      { name: 'ring', kind: 'ring', path: join(ringRoot, 'server1') },
      { name: 'archive', kind: 'archive', path: storageDir, totalBytes: 100 * GB },
    ])
    .returning();
  const [channel] = await db
    .insert(channels)
    .values({
      networkId: 32738,
      serviceId: 1040,
      mirakcServiceId: 32738 * 100000 + 1040,
      name: '日テレ１',
      type: 'GR',
      channel: '25',
      transportGroup: 'GR25',
      timeshiftEnabled: true,
    })
    .returning();
  if (ring === undefined || archive === undefined || channel === undefined) {
    throw new Error('テストの準備に失敗した');
  }

  const world: World = {
    db,
    redis,
    queues,
    redisUrl,
    databaseUrl,
    base,
    archiveRoot,
    ringRoot,
    outsideRoot,
    storageDir,
    channelId: channel.id,
    archiveId: archive.id,
    ringId: ring.id,
    logs,
    deps: (overrides = {}) => ({
      db,
      client: createMirakcClient({ baseUrl: 'http://127.0.0.1:9' }),
      mirakcABaseUrl: 'http://127.0.0.1:9',
      queues,
      redis,
      log,
      now: () => new Date(),
      archiveRoot,
      ringRoot,
      // 復号する場所の自動の判定は、放送を受けに行かない（試験ごとに差し替える）
      probeStreamDecode: () => Promise.resolve({ result: 'unknown', channel: null }),
      ...overrides,
    }),
    reset: async () => {
      await db.execute(
        sql`truncate table jobs, channel_health, notifications, recording_events, keeps, series_rules, quality_rules, program_media, programs, series, users restart identity cascade`,
      );
      await db.update(storages).set({ usedBytes: 0 });
      // 設定は既定値に戻す（テストが変えたものを持ち越さない）
      await db.delete(settings);
      await seed(db);
      await redis.flushdb();
      logs.length = 0;
    },
    addConverted: async (options = {}) => {
      const n = sequence++;
      const programId = 327380104010000 + n;
      const recordedFrom = options.recordedFrom ?? new Date(Date.now() - 3 * DAY);
      const recordedTo = new Date(recordedFrom.getTime() + 3_600_000);
      await db
        .insert(programs)
        .overridingSystemValue()
        .values({
          id: programId,
          mirakcProgramId: programId,
          channelId: channel.id,
          eventId: n,
          startAt: recordedFrom,
          endAt: recordedTo,
          durationMs: 3_600_000,
          name: options.name ?? `番組${n}`,
        })
        .onConflictDoNothing();
      const path = options.path ?? join(storageDir, `${programId}-${n}.ts`);
      const thumbnailPath = path.replace(/\.ts$/, '.jpg');
      if (options.withoutFile !== true) {
        await mkdir(join(path, '..'), { recursive: true });
        await writeFile(path, 'ts');
        await writeFile(thumbnailPath, 'jpg');
      }
      const status = options.status ?? 'ready';
      const recordId = 1_790_000_000 + n;
      const recordingId = await ensureTimeshiftRecording(db, {
        programId,
        recorder: 'ch_3273801040',
        recordId,
        recordedFrom,
      });
      const [row] = await db
        .insert(programMedia)
        .values({
          programId,
          recordingId,
          kind: 'converted',
          status,
          quality: options.quality ?? 'standard',
          storageId: options.storageId ?? archive.id,
          path: status === 'ready' ? path : null,
          thumbnailPath: status === 'ready' ? thumbnailPath : null,
          sizeBytes: options.sizeBytes ?? 2 * GB,
          durationMs: 3_600_000,
          recordedFrom,
          recordedTo,
          expiresAt:
            options.expiresAt === undefined
              ? new Date(recordedTo.getTime() + 14 * DAY)
              : options.expiresAt,
        })
        .returning();
      if (row === undefined) throw new Error('変換版の行を作れなかった');
      if (options.overwriteAt !== undefined) {
        await db.insert(programMedia).values({
          programId,
          recordingId,
          kind: 'broadcast',
          status: options.broadcastStatus ?? 'available',
          recordedFrom,
          recordedTo,
          sizeBytes: 5 * GB,
          estimatedOverwriteAt: options.overwriteAt,
        });
      }
      return { mediaId: row.id, programId, path, thumbnailPath };
    },
    stop: async () => {
      await queues.close();
      await redis.quit().catch(() => undefined);
      await handle.close();
      await Promise.all([pg.stop(), redisContainer.stop()]);
      await rm(base, { recursive: true, force: true });
    },
  };
  return world;
}
