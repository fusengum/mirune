/**
 * CMスキップのロゴの片づけ。
 *
 * 1. 世代：使い終わった（retired）ロゴは局ごとに新しい5つまで、失敗は1日、確かめ済みのまま使われなかったものは7日で、
 *    `cm_logos`の行（と`cm_analyses`の行）を消す（`pickLogosToPrune`）
 * 2. 画像：保存先の`cm-logos/<局>/<ロゴ>/`のうち、`cm_logos`に行のないものを消す。webがロゴを消した（DELETE）あとの
 *    依頼（`cleanup-cm-logos`）と、突き合わせのたびに行う。webは保存先を読み取り専用で持つので、消すのはここだけ
 *
 * 消すのは、保存先と`MIRUNE_ARCHIVE_ROOT`の両方の下の`cm-logos/`の中の、決まった名前の画像だけである
 * （`adapters/cm-logo-files.ts`）。
 *
 * - キュー：`registry`（`cleanup-cm-logos`。ペイロードは`@mirune/shared/queue`の`registryPayloadSchema`）
 * - ジョブを積む側：web（ロゴの削除のあと）。突き合わせからも{@link sweepCmLogos}を呼ぶ
 *
 * @see docs/design/cm-detection.md §4.8
 * @module
 */
import { and, eq, inArray } from 'drizzle-orm';
import { cmAnalyses, cmLogos, storages } from '@mirune/shared/db';
import { pickLogosToPrune } from '@mirune/shared/domain';
import { type RegistryPayload, redisKeys } from '@mirune/shared/queue';
import { listCmLogoDirs, removeCmLogoDir } from '../../adapters/cm-logo-files';
import { PathRejected } from '../../adapters/storage';
import type { Deps } from './deps';

/** registryの`cleanup-cm-logos`のペイロード */
type CleanupPayload = Extract<RegistryPayload, { kind: 'cleanup-cm-logos' }>;

/**
 * registryのペイロードがロゴの片づけの依頼（`cleanup-cm-logos`）かを判定する。
 *
 * @param payload - registryキューのペイロード
 * @returns ロゴの片づけの依頼なら`true`
 */
export const isCmLogoCleanupPayload = (payload: RegistryPayload): payload is CleanupPayload =>
  payload.kind === 'cleanup-cm-logos';

/** {@link sweepCmLogos}の結果 */
export interface CmLogoCleanupResult {
  /** 世代の片づけで消したロゴの数 */
  pruned: number;
  /** 消した画像のディレクトリの数 */
  removedDirs: number;
}

/**
 * 世代の片づけ。消してよいロゴの行を消す。待っている検出のあるロゴは、片づけが検出を取り下げるまで残す。
 *
 * @param deps - coordinatorの依存
 * @returns 消したロゴの数
 */
async function pruneLogoGenerations(deps: Deps): Promise<number> {
  const { db, redis, log } = deps;
  const rows = await db
    .select({
      id: cmLogos.id,
      channelId: cmLogos.channelId,
      status: cmLogos.status,
      retiredAt: cmLogos.retiredAt,
      updatedAt: cmLogos.updatedAt,
    })
    .from(cmLogos)
    .where(inArray(cmLogos.status, ['retired', 'failed', 'ready']));
  const picked = pickLogosToPrune(rows, deps.now());
  if (picked.length === 0) return 0;
  const busy = new Set(
    (
      await db
        .select({ logoId: cmAnalyses.logoId })
        .from(cmAnalyses)
        .where(
          and(
            inArray(cmAnalyses.logoId, picked),
            inArray(cmAnalyses.status, ['queued', 'running']),
          ),
        )
    ).map((row) => row.logoId),
  );
  const ids = picked.filter((id) => !busy.has(id));
  if (ids.length === 0) return 0;
  // 選んだあとに状態が変わったロゴ（使い直された、など）は消さない
  const deleted = await db
    .delete(cmLogos)
    .where(and(inArray(cmLogos.id, ids), inArray(cmLogos.status, ['retired', 'failed', 'ready'])))
    .returning({ id: cmLogos.id });
  for (const { id } of deleted) {
    await redis.del(redisKeys.cmLogoLgd(id)).catch(() => undefined);
  }
  if (deleted.length > 0) {
    log.info({ logoIds: deleted.map((row) => row.id) }, '古いCMスキップのロゴの世代を消した');
  }
  return deleted.length;
}

/**
 * 画像の片づけ。`cm_logos`に行のないディレクトリを、使える保存先（archive）のすべてから消す。
 *
 * @param deps - coordinatorの依存
 * @returns 消したディレクトリの数
 */
async function removeOrphanLogoDirs(deps: Deps): Promise<number> {
  const { db, log, archiveRoot } = deps;
  const archives = await db.select().from(storages).where(eq(storages.kind, 'archive'));
  let removed = 0;
  for (const storage of archives) {
    const roots = [archiveRoot];
    let dirs;
    try {
      // 先にディレクトリを読み、そのあと行を引く（ディレクトリは行を作ってからできるので、読んだディレクトリの行は必ず先にある）
      dirs = await listCmLogoDirs(storage.path, roots);
    } catch (error) {
      if (!(error instanceof PathRejected)) throw error;
      log.warn({ err: error, storageId: storage.id }, 'ロゴの画像の置き場を読めなかった');
      continue;
    }
    if (dirs.length === 0) continue;
    const alive = await db
      .select({ id: cmLogos.id, channelId: cmLogos.channelId })
      .from(cmLogos)
      .where(
        inArray(
          cmLogos.id,
          dirs.map((dir) => dir.logoId),
        ),
      );
    const exists = new Set(alive.map((row) => `${row.channelId}/${row.id}`));
    for (const dir of dirs) {
      if (exists.has(`${dir.channelId}/${dir.logoId}`)) continue;
      try {
        const outcome = await removeCmLogoDir(storage.path, roots, dir);
        if (outcome === 'removed') removed += 1;
        else if (outcome === 'kept') {
          log.warn(
            { storageId: storage.id, ...dir },
            'ロゴの画像の置き場に消せないものがあるので残した',
          );
        }
      } catch (error) {
        log.warn({ err: error, storageId: storage.id, ...dir }, 'ロゴの画像の置き場を消せなかった');
      }
    }
  }
  return removed;
}

/**
 * 世代の片づけと、行のないロゴの画像の片づけを行う。突き合わせのたびと、webの依頼（`cleanup-cm-logos`）で呼ぶ。
 *
 * @param deps - coordinatorの依存
 * @returns 消したロゴと画像のディレクトリの数
 */
export async function sweepCmLogos(deps: Deps): Promise<CmLogoCleanupResult> {
  const pruned = await pruneLogoGenerations(deps);
  const removedDirs = await removeOrphanLogoDirs(deps);
  if (removedDirs > 0) deps.log.info({ removedDirs }, 'ロゴの画像の置き場を消した');
  return { pruned, removedDirs };
}

/**
 * ロゴの片づけの依頼（`cleanup-cm-logos`）を処理する。
 *
 * @param deps - coordinatorの依存
 * @returns ジョブの結果を表す文字列（`pruned:<数>,removed:<数>`）
 */
export async function handleCmLogoCleanup(deps: Deps): Promise<string> {
  const { pruned, removedDirs } = await sweepCmLogos(deps);
  return `pruned:${pruned},removed:${removedDirs}`;
}
