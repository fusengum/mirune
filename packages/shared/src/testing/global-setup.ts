import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer } from '@testcontainers/redis';
import type { TestProject } from 'vitest/node';
import { TEST_POSTGRES_IMAGE, TEST_REDIS_IMAGE } from './index';

/*
 * 結合テストの前に、Postgres・Redisのコンテナを1組だけ起こし、全部の試験で使い回す（vitestのglobalSetup）。
 *
 * 試験のファイルごとにコンテナを起こすと、並列に走らせたときにdockerが詰まり、testcontainersの
 * 「コンテナのポートがホストに繋がるまで」の待ち（30秒、変えられない）を超えて落ちることがある。
 * 1組を共有すれば、CIのservicesと同じ形（試験ごとに別のデータベース、別のRedisの番号）になる。
 *
 * - MIRUNE_TEST_DATABASE_URL、MIRUNE_TEST_REDIS_URLが既にあれば（CI）、何も起こさない
 * - 結合テストを流さないとき（単体テストなど）も、何も起こさない。dockerを要らないままにする
 * - 起こしたコンテナの接続先は、環境変数に入れて試験のプロセスへ渡す
 */

const hasValue = (name: string): boolean => (process.env[name] ?? '') !== '';

/** 結合テストを流す指定か（`vitest run integration`、結合テストのファイルの指定） */
const runsIntegration = (project: TestProject): boolean =>
  (project.vitest.config.filters ?? []).some((filter) => filter.includes('integration'));

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const stops: (() => Promise<void>)[] = [];
  const needPostgres = !hasValue('MIRUNE_TEST_DATABASE_URL');
  const needRedis = !hasValue('MIRUNE_TEST_REDIS_URL');

  if ((needPostgres || needRedis) && runsIntegration(project)) {
    const startPostgres = async (): Promise<void> => {
      // CIのservicesと同じ設定（試験ごとにデータベースを作るので接続の上限を上げ、fsyncは切る）
      const container = await new PostgreSqlContainer(TEST_POSTGRES_IMAGE)
        .withCommand(['postgres', '-c', 'max_connections=300', '-c', 'fsync=off'])
        .start();
      // コンテナの利用者（試験用の管理者）が、試験ごとのデータベースを作る
      process.env.MIRUNE_TEST_DATABASE_URL = container.getConnectionUri();
      stops.push(async () => {
        await container.stop();
      });
    };
    const startRedis = async (): Promise<void> => {
      const container = await new RedisContainer(TEST_REDIS_IMAGE).start();
      process.env.MIRUNE_TEST_REDIS_URL = container.getConnectionUrl();
      stops.push(async () => {
        await container.stop();
      });
    };
    await Promise.all([
      needPostgres ? startPostgres() : undefined,
      needRedis ? startRedis() : undefined,
    ]);
  }

  return async () => {
    for (const stop of stops) await stop();
  };
}
