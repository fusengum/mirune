/**
 * DBへの接続。drizzleのクライアントを作り、webとworkerとCLIが同じ形で使う。
 *
 * @module
 */
import type { Logger } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';

/** drizzleのクライアント。スキーマ（`./schema`）を渡してあるので、`db.query`が使える */
export type Database = ReturnType<typeof drizzle<typeof schema>>;

/** {@link createDb}の結果 */
export interface DatabaseHandle {
  /** drizzleのクライアント */
  db: Database;
  /** 接続を閉じる。プロセスを終える前に呼ぶ */
  close: () => Promise<void>;
}

/** {@link createDb}の引数 */
export interface CreateDbOptions {
  /** 接続プールの最大の接続数。省略時は10 */
  max?: number;
  /** Postgresの記録とpg_stat_activityに出る、接続の名前（どのプロセスの接続か分かるように） */
  applicationName?: string;
  /** 発行したSQLを受け取る（テストで問い合わせの数を数えるときなど） */
  logger?: Logger;
}

/**
 * DBに接続し、drizzleのクライアントと、接続を閉じる関数を返す。
 *
 * @param databaseUrl Postgresの接続URL
 * @param options 接続プールの大きさ、接続の名前、SQLのlogger
 * @returns クライアントと`close`
 */
export function createDb(databaseUrl: string, options: CreateDbOptions = {}): DatabaseHandle {
  const client = postgres(databaseUrl, {
    max: options.max ?? 10,
    ...(options.applicationName === undefined
      ? {}
      : { connection: { application_name: options.applicationName } }),
  });
  return {
    db: drizzle(client, {
      schema,
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    }),
    close: () => client.end(),
  };
}
