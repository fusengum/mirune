import { randomBytes } from 'node:crypto';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer } from '@testcontainers/redis';
import { Redis } from 'ioredis';
import { type SQL, sql } from 'drizzle-orm';
import postgres from 'postgres';
import type { Database } from '../db/client';
import { type Viewer, createViewer, listViewers } from '../db/viewers';

/*
 * 結合テストのPostgresとRedis（試験の中だけで使う）。
 *
 * - 環境変数MIRUNE_TEST_DATABASE_URLがあれば、そのPostgresの中に試験ごとのデータベースを作る
 *   （CREATE DATABASEできる利用者で、既にあるデータベースを指すURL。CIのservicesのPostgres）。
 *   止めるときに消す。名前は毎回別なので、並列に走っても干渉しない
 * - 環境変数MIRUNE_TEST_REDIS_URLがあれば、そのRedisの番号付きのデータベース（1から）を1つ借りる。
 *   借りている印は0番に置き、返すまでほかの試験には貸さない。借りたときと返すときに、その番号を空にする
 * - どちらもなければ、testcontainersでコンテナを立てる（dockerが使える手元）。
 *   結合テストをまとめて流すとき（`vitest run integration`）は、vitestのglobalSetup（global-setup.ts）が
 *   コンテナを1組だけ起こして上の環境変数に入れるので、試験のファイルごとにコンテナを起こさない
 *
 * Redisを借りる形では、試験の中でFLUSHALLを使わない（ほかの試験の番号まで消える）。FLUSHDBを使う。
 */

export const TEST_POSTGRES_IMAGE = 'postgres:16';
export const TEST_REDIS_IMAGE = 'redis:7';

export interface TestService {
  /** つなぐ先 */
  url: string;
  /** 片づける（作ったデータベースを消す、借りた番号を返す、コンテナを止める） */
  stop: () => Promise<void>;
}

const env = (name: string): string | undefined => {
  const value = process.env[name];
  return value === undefined || value === '' ? undefined : value;
};

/** 共有のPostgres・Redisを使う（コンテナを立てない）か */
export const usesSharedTestServices = (): boolean =>
  env('MIRUNE_TEST_DATABASE_URL') !== undefined || env('MIRUNE_TEST_REDIS_URL') !== undefined;

/**
 * コンテナの起動を、失敗したら1回だけやり直す。testcontainersはポートがホストに繋がるまでの待ちが30秒で固定で、
 * dockerが混み合うと超えることがある。結合テストをvitestのglobalSetup（global-setup.ts）経由で流すときは、
 * コンテナを1組だけ起こして使い回すので、ここは通らない（単独のファイルを手で流すときの備え）
 */
async function withRetry<T>(start: () => Promise<T>): Promise<T> {
  try {
    return await start();
  } catch {
    return start();
  }
}

// --- Postgres -----------------------------------------------------------------

export async function startTestPostgres(): Promise<TestService> {
  const adminUrl = env('MIRUNE_TEST_DATABASE_URL');
  if (adminUrl === undefined) {
    const container = await withRetry(() => new PostgreSqlContainer(TEST_POSTGRES_IMAGE).start());
    return {
      url: container.getConnectionUri(),
      stop: async () => {
        await container.stop();
      },
    };
  }

  const name = `mirune_test_${process.pid}_${randomBytes(6).toString('hex')}`;
  const admin = (): postgres.Sql => postgres(adminUrl, { max: 1, onnotice: () => undefined });
  const create = admin();
  try {
    await create.unsafe(`create database "${name}"`);
    // truncate ... cascadeのNOTICEで、CIの記録（4MBの上限）が埋まるのを防ぐ。このデータベースの全接続（pg_dumpなども）に効く
    await create.unsafe(`alter database "${name}" set client_min_messages = warning`);
  } finally {
    await create.end();
  }
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    stop: async () => {
      const drop = admin();
      try {
        // 試験が閉じ忘れた接続があっても消す（PostgreSQL 13から）
        await drop.unsafe(`drop database if exists "${name}" with (force)`);
      } finally {
        await drop.end();
      }
    },
  };
}

// --- Redis --------------------------------------------------------------------

const LEASE_PREFIX = 'mirune-test:db-lease:';
/** 借りている印の期限。試験が落ちて返し忘れても、この時間で貸せるようになる */
const LEASE_SECONDS = 3600;
/** 空きがないときに待つ長さの上限 */
const LEASE_WAIT_MS = 10 * 60_000;

/** 番号付きのデータベースのURL（redis://host:port/N） */
function withDbIndex(baseUrl: string, index: number): string {
  const url = new URL(baseUrl);
  url.pathname = `/${index}`;
  return url.toString();
}

async function databaseCount(control: Redis): Promise<number> {
  try {
    const reply = (await control.config('GET', 'databases')) as unknown;
    if (Array.isArray(reply) && typeof reply[1] === 'string') {
      const count = Number(reply[1]);
      if (Number.isInteger(count) && count > 1) return count;
    }
  } catch {
    // CONFIGが使えないRedisでは既定の数とみなす
  }
  return 16;
}

/** 空いている番号を1つ借りる。空きがなければ、返されるまで待つ */
async function leaseDbIndex(control: Redis, token: string): Promise<number> {
  const count = await databaseCount(control);
  const deadline = Date.now() + LEASE_WAIT_MS;
  for (;;) {
    for (let candidate = 1; candidate < count; candidate += 1) {
      const ok = await control.set(`${LEASE_PREFIX}${candidate}`, token, 'EX', LEASE_SECONDS, 'NX');
      if (ok === 'OK') return candidate;
    }
    if (Date.now() > deadline) {
      throw new Error(`試験用のRedisに空いている番号がない（${count - 1}個とも使用中）`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

export async function startTestRedis(): Promise<TestService> {
  const baseUrl = env('MIRUNE_TEST_REDIS_URL');
  if (baseUrl === undefined) {
    const container = await withRetry(() => new RedisContainer(TEST_REDIS_IMAGE).start());
    return {
      url: container.getConnectionUrl(),
      stop: async () => {
        await container.stop();
      },
    };
  }

  const control = new Redis(withDbIndex(baseUrl, 0), { lazyConnect: true });
  await control.connect();
  const token = `${process.pid}-${randomBytes(6).toString('hex')}`;
  let leased: number;
  try {
    leased = await leaseDbIndex(control, token);
  } catch (error) {
    await control.quit().catch(() => undefined);
    throw error;
  }
  const flush = async () => {
    const db = new Redis(withDbIndex(baseUrl, leased), { lazyConnect: true });
    try {
      await db.connect();
      await db.flushdb();
    } finally {
      await db.quit().catch(() => undefined);
    }
  };
  try {
    await flush();
  } catch (error) {
    await control.del(`${LEASE_PREFIX}${leased}`).catch(() => undefined);
    await control.quit().catch(() => undefined);
    throw error;
  }
  return {
    url: withDbIndex(baseUrl, leased),
    stop: async () => {
      try {
        await flush();
        const key = `${LEASE_PREFIX}${leased}`;
        if ((await control.get(key)) === token) await control.del(key);
      } finally {
        await control.quit().catch(() => undefined);
      }
    },
  };
}

// --- 待ち合わせ ---------------------------------------------------------------

/**
 * 別の接続が行や鍵のロックを待っている状態になるまで待つ。「ロックを押さえている間に来た処理は待たされる」
 * 試験で、固定の時間（sleep）を置いて待たされているはずと決めつけると、混んだ計算機で外れる。
 * 待たされる側を始めたあとにこれを呼び、待っているのを見てから、押さえている側を放す。
 * `isSettled`は、待たされる側がすでに終わったか。終わっていれば（待たされなかった）待つのをやめて返す
 */
export async function waitForLockWaiter(
  db: { execute: (query: SQL) => PromiseLike<unknown> },
  isSettled: () => boolean,
  limitMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!isSettled()) {
    const rows = (await db.execute(sql`
      select 1 as waiting from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`)) as unknown[];
    if (rows.length > 0) return;
    if (Date.now() > deadline) throw new Error('ロックを待つ接続が現れなかった');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
export * from './media-fixtures';

// --- ユーザー -------------------------------------------------------------------

/**
 * 試験で使うユーザーの行（なければ作る。あればいちばん番号の小さい行）。
 * マイグレーションはユーザーを0人にするので、利用者の行が要る試験はこれで作る
 */
export async function ensureTestViewer(db: Database, name = 'はるか'): Promise<Viewer> {
  const [first] = await listViewers(db);
  if (first !== undefined) return first;
  const created = await createViewer(db, { name, color: 'blue', pinHash: null });
  if (!created.ok) throw new Error(`試験のユーザーを作れなかった：${created.error}`);
  return created.viewer;
}
