/**
 * 全録の環境の初期化。DBの表を空にして、初期値を入れ直す。
 *
 * @see docs/design/reset.md §2
 * @module
 */
import { sql } from 'drizzle-orm';
import { RESET_TRUNCATE_TABLES } from '../domain/reset';
import type { Database } from './client';
import { seedInto } from './seed';

/**
 * 全録の環境のDBを初期化する。
 *
 * 利用者の表（users、user_keywords）以外をTRUNCATEし、初期値（設定とプロファイル）を入れ直す。1つのトランザクションで行い、
 * マイグレーションの表には触れない。呼び出し側が、DBを使うweb・workerを止めてから呼ぶ。何度呼んでも同じ状態になる。
 *
 * @see docs/design/reset.md §2
 * @param db 初期化するDB
 * @returns TRUNCATEした表の数と、入れた初期値の件数
 */
export async function resetDatabase(
  db: Database,
): Promise<{ tables: number; settings: number; profiles: number }> {
  return db.transaction(async (tx) => {
    // 表の名前は定数（RESET_TRUNCATE_TABLES）だけで、利用者の入力は入らない
    const names = RESET_TRUNCATE_TABLES.map((name) => `"${name}"`).join(', ');
    await tx.execute(sql.raw(`truncate table ${names} restart identity cascade`));
    const seeded = await seedInto(tx);
    return { tables: RESET_TRUNCATE_TABLES.length, ...seeded };
  });
}
