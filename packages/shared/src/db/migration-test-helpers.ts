/**
 * マイグレーションの試験で、途中のマイグレーションまでのDBを作るヘルパー。
 *
 * @module
 */
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Database } from './client';
import { runMigrations } from './migrate';

const migrationsFolder = fileURLToPath(new URL('./migrations', import.meta.url));

/**
 * 指したマイグレーション（tag）まで当てる。それより後のマイグレーションがあっても、その試験の形のDBを確かめられる。
 *
 * ジャーナルを切り詰めたコピーを一時ディレクトリに作って当て、終わったら消す。
 *
 * @param db 当てる先のDB
 * @param lastTag 最後に当てるマイグレーションの`tag`（ジャーナルの項目の名前）
 * @throws ジャーナルに`lastTag`がないとき
 */
export async function runMigrationsThrough(db: Database, lastTag: string): Promise<void> {
  const tmp = await mkdtemp(join(tmpdir(), 'mirune-migrations-'));
  try {
    await cp(migrationsFolder, tmp, { recursive: true });
    const journalPath = join(tmp, 'meta', '_journal.json');
    const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
      entries: { tag: string }[];
    };
    const index = journal.entries.findIndex((entry) => entry.tag === lastTag);
    if (index < 0) throw new Error(`マイグレーションがない: ${lastTag}`);
    journal.entries = journal.entries.slice(0, index + 1);
    await writeFile(journalPath, JSON.stringify(journal));
    await runMigrations(db, tmp);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
