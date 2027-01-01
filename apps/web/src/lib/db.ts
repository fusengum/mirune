/**
 * webのDB接続。プロセスで1つを使い回す。
 *
 * @module
 */
import { type DatabaseHandle, type Database, createDb } from '@mirune/shared/db';
import { getEnv } from './env';

const globalForDb = globalThis as unknown as { miruneDb?: DatabaseHandle };

/**
 * DBの接続を返す。接続は1つのプロセスで使い回す（開発時のホットリロードでも増やさない）。
 *
 * @returns DBの接続
 */
export function getDb(): Database {
  globalForDb.miruneDb ??= createDb(getEnv().DATABASE_URL, {
    max: 5,
    applicationName: 'mirune-web',
  });
  return globalForDb.miruneDb.db;
}
