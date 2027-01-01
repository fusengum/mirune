/**
 * マシン（ワーカー）ごとのMiruneのバージョン。`workers`を読むだけ。
 *
 * @see docs/design/release-update.md §3.4
 * @module
 */
import { asc } from 'drizzle-orm';
import { type Database, workers } from '@mirune/shared/db';

/** バージョンのカードの1行 */
export interface WorkerVersion {
  /** ワーカーの番号（`workers.id`） */
  id: number;
  /** 利用者が付けた名前。nullなら役割から決める */
  displayName: string | null;
  /** 担当する役割 */
  roles: string[];
  /** ワーカーのバージョン。バージョンを知らせない古いワーカーはnull */
  version: string | null;
}

/**
 * ワーカーのバージョンを読む。
 *
 * @param db - DB
 * @returns ワーカーの番号の順
 */
export async function loadWorkerVersions(db: Database): Promise<WorkerVersion[]> {
  return db
    .select({
      id: workers.id,
      displayName: workers.displayName,
      roles: workers.roles,
      version: workers.version,
    })
    .from(workers)
    .orderBy(asc(workers.id));
}
