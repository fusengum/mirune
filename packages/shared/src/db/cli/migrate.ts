/**
 * DBのマイグレーションを当て、初期値（設定と変換プロファイル）を入れるCLI。
 *
 * 環境変数`DATABASE_URL`のDBに接続し、`MIRUNE_MIGRATIONS_DIR`（省略時はこのファイルの隣の`migrations`）の
 * マイグレーションを当ててから{@link seed}を呼ぶ。何度実行しても利用者の編集は上書きしない。
 *
 * @example
 * docker compose run --rm db-migrate
 * @module
 */
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../../env';
import { createDb } from '../client';
import { runMigrations } from '../migrate';
import { seed } from '../seed';

const env = loadEnv('migrate');
const migrationsFolder =
  env.MIRUNE_MIGRATIONS_DIR ?? fileURLToPath(new URL('./migrations', import.meta.url));

const { db, close } = createDb(env.DATABASE_URL, { max: 1, applicationName: 'mirune-migrate' });
try {
  console.log(`マイグレーションを当てる: ${migrationsFolder}`);
  await runMigrations(db, migrationsFolder);
  const seeded = await seed(db);
  console.log(
    `初期値を入れた: settings ${seeded.settings}件、変換プロファイル${seeded.profiles}件`,
  );
} finally {
  await close();
}
