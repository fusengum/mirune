/**
 * DBのマイグレーションを当てる。
 *
 * @module
 */
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import type { Database } from './client';

/**
 * マイグレーションのフォルダーのSQLを、まだ当てていないものだけ順に当てる。
 *
 * @param db 当てる先のDB
 * @param migrationsFolder マイグレーションのSQLと`meta/_journal.json`があるディレクトリのパス
 */
export async function runMigrations(db: Database, migrationsFolder: string): Promise<void> {
  await migrate(db, { migrationsFolder });
}
