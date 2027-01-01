/**
 * 全録から外した局の放送画質の扱い。
 *
 * 全録の計画から外すと、mirakc Aのentrypointがリングのファイルを`orphan/`に移す。移したあとの記録は
 * mirakcが知らないが、ファイルとして読める。外した局の放送画質の行を`detached`にして、リングを直接読んで再生できるようにし、
 * 外してから放送画質の期間が過ぎたら（または設定画面から頼まれたら）ファイルを削除する。
 *
 * 呼び出す側は、突き合わせ（{@link detachVanishedRecords}）と、自動削除・設定画面・管理コマンド（{@link purgeDetached}）。
 * 触れるのはDB（`program_media`）とリングのルートの下のファイルシステム。
 *
 * @see docs/design/retention.md §7.6
 * @module
 */
import { stat } from 'node:fs/promises';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import {
  channels,
  countRingWaits,
  listRingWaits,
  programMedia,
  refreshKeepCopyStates,
  storages,
} from '@mirune/shared/db';
import { detachedExpiresAt, isDetachedExpired } from '@mirune/shared/domain';
import { isInsideRoot } from '@mirune/shared/paths';
import {
  type OrphanSet,
  listOrphanSets,
  purgeOrphanSet,
  readOrphanRecordIds,
} from '../../adapters/orphan-rings';
import type { Deps } from './deps';
import { notifyKeepCopyChanges } from './keep-copy';
import { raiseNotification } from './notify';

/** 局の放送画質の期間が分からないとき（局の行がない）の日数。局の既定と同じ */
const FALLBACK_RING_DAYS = 2;

/**
 * recorderの名前（`ch_<サービスID>`）からサービスIDを取り出す。
 *
 * @param recorder - recorderの名前
 * @returns サービスID。読めなければ`null`
 */
export const serviceIdOfRecorder = (recorder: string): number | null => {
  const match = /^ch_(\d{1,12})$/.exec(recorder);
  return match?.[1] === undefined ? null : Number(match[1]);
};

/** 外した局のリングの組と、それがある保存先 */
interface OrphanFound {
  /** リングの組 */
  set: OrphanSet;
  /** リングがある保存先のID */
  storageId: number;
  /** data-fileの中の記録の番号 */
  recordIds: Set<number>;
}

/**
 * 全録の保存先（ringの保存先で、リングのルートの下にあるもの）を探す。ルートの外にあるものは読まない。
 *
 * @param deps - DB、リングのルート、ログ
 * @returns リングのルートの下にある保存先
 */
async function ringStoragesUnderRoot(deps: Pick<Deps, 'db' | 'ringRoot' | 'log'>) {
  const rows = await deps.db
    .select()
    .from(storages)
    .where(eq(storages.kind, 'ring'))
    .orderBy(asc(storages.id));
  return rows.filter((row) => {
    if (isInsideRoot(deps.ringRoot, row.path, { allowRoot: true })) return true;
    deps.log.warn(
      { storage: row.name },
      '全録の置き場がリングのルートの外にあるので、外した局のリングを探さない',
    );
    return false;
  });
}

/** 全録から外した局かを調べる、放送画質の行 */
export interface DetachCandidate {
  /** `program_media`のID */
  mediaId: number;
  /** 番組のID */
  programId: number;
  /** recorderの名前（`ch_<サービスID>`） */
  recorder: string;
  /** mirakcの記録の番号 */
  recordId: number;
  /** 行の状態（`recording`か`available`） */
  status: string;
}

/** {@link detachVanishedRecords}の結果 */
export interface DetachSummary {
  /** 外した局のリングから読める状態（`detached`）にした行の数 */
  detached: number;
  /** もう読めない状態（`overwritten`）にした行の数 */
  overwritten: number;
}

/**
 * 全録から外した局（mirakcのrecorder一覧にない）の、録画中・残っている放送画質の行を処理する。
 * `orphan/`に移したリングにその記録が入っていれば`detached`（読める）、なければ`overwritten`（もう読めない）にする。
 * リングを見られない構成（このマシンにリングがない）では、すべて`overwritten`にする。
 *
 * @param deps - coordinatorの依存
 * @param rows - 全録から外した局かを調べる行
 * @returns 状態ごとに更新した行の数
 */
export async function detachVanishedRecords(
  deps: Deps,
  rows: readonly DetachCandidate[],
): Promise<DetachSummary> {
  const { db, log } = deps;
  const summary: DetachSummary = { detached: 0, overwritten: 0 };
  if (rows.length === 0) return summary;
  // 全録の録画先のディスクが外れているあいだは、リングが見えないのを「上書きされた」と見なさない（次の突き合わせで調べ直す）
  if (deps.storageGuard !== undefined && !(await deps.storageGuard.check('ring'))) {
    log.warn(
      { rows: rows.length },
      '録画用のディスクが見つからないので、全録から外した局のリングを調べない（全録の録画先）',
    );
    return summary;
  }

  const ringStorages = await ringStoragesUnderRoot(deps);
  const foundByService = new Map<number, OrphanFound[]>();
  const findSets = async (serviceId: number): Promise<OrphanFound[]> => {
    const cached = foundByService.get(serviceId);
    if (cached !== undefined) return cached;
    const found: OrphanFound[] = [];
    for (const storage of ringStorages) {
      let sets: OrphanSet[];
      try {
        sets = await listOrphanSets(storage.path);
      } catch (error) {
        log.warn({ err: error, storage: storage.name }, '外した局のリングを調べられなかった');
        continue;
      }
      for (const set of sets) {
        if (set.serviceId !== serviceId || set.tsFile === null || set.dataFile === null) continue;
        const recordIds = await readOrphanRecordIds(set.dataFile);
        if (recordIds !== null) found.push({ set, storageId: storage.id, recordIds });
      }
    }
    // 新しい回（外した時刻が新しい）を先に当てる
    found.sort((a, b) => b.set.stampSec - a.set.stampSec);
    foundByService.set(serviceId, found);
    return found;
  };

  const channelRows = await db.select().from(channels);
  const ringDaysOf = (serviceId: number): number => {
    const channel = channelRows.find((row) => row.mirakcServiceId === serviceId);
    return channel === undefined ? FALLBACK_RING_DAYS : Number(channel.ringDays);
  };

  const touched: number[] = [];
  for (const row of rows) {
    const serviceId = serviceIdOfRecorder(row.recorder);
    const match =
      serviceId === null
        ? undefined
        : (await findSets(serviceId)).find((found) => found.recordIds.has(row.recordId));
    if (serviceId === null || match === undefined || match.set.tsFile === null) {
      await db
        .update(programMedia)
        .set({ status: 'overwritten' })
        .where(
          and(
            eq(programMedia.id, row.mediaId),
            inArray(programMedia.status, ['recording', 'available']),
          ),
        );
      summary.overwritten += 1;
      touched.push(row.programId);
      continue;
    }
    const detachedAt = new Date(match.set.stampSec * 1000);
    await db
      .update(programMedia)
      .set({
        status: 'detached',
        storageId: match.storageId,
        path: match.set.tsFile,
        dataPath: match.set.dataFile,
        detachedAt,
        expiresAt: detachedExpiresAt(detachedAt, ringDaysOf(serviceId)),
        // 録画中に外した記録は、途中までしか入っていない
        ...(row.status === 'recording' ? { isPartial: true } : {}),
      })
      .where(
        and(
          eq(programMedia.id, row.mediaId),
          inArray(programMedia.status, ['recording', 'available']),
        ),
      );
    summary.detached += 1;
    touched.push(row.programId);
  }
  await notifyKeepCopyChanges(deps, await refreshKeepCopyStates(db, touched));
  return summary;
}

/** {@link purgeDetached}の結果 */
export interface PurgeSummary {
  /** 見つけた外した局のリングの組 */
  sets: number;
  /** 削除した組 */
  purged: number;
  /** 削除したファイルの数 */
  files: number;
  /** 期間がまだ過ぎていない、またはリングを元にした変換（forceのみ）・コピーを待っている番組があるので残した組 */
  waiting: number;
  /** 削除の対象として認められず、削除しなかった組の数 */
  rejected: number;
  /** 権限がなくて削除できなかった組 */
  permission: number;
  /** そのほかの理由で削除できなかった組の数 */
  failed: number;
  /** 放送画質の行を、もう読めない状態（overwritten）にした数 */
  rows: number;
}

/** {@link purgeDetached}の設定 */
export interface PurgeOptions {
  /** `true`なら期間を待たずに削除する（設定画面・管理コマンドの「今すぐ削除」） */
  force: boolean;
  /** mirakcのサービスID。`null`なら外したすべての局 */
  serviceId: number | null;
}

/**
 * 外した局のリング（`orphan/`のファイル）を、期間が過ぎたもの（`force`なら指定の局のすべて）から削除し、
 * それを指す放送画質の行を`overwritten`にする。ファイルがなくなっているのに`detached`のままの行も直す。
 * 消すのは{@link purgeOrphanSet}が許す`orphan/`の下のリングのファイルのみ。リングを元にした「残す」処理（コピー）を待っている番組がある組は
 * 残し、次の実行で改めて判断する。`force`では変換を待っている番組も待つ（削除すると、変換も代わりに残すコピーも失敗する）。
 * 削除できなかった組は、通知（`detached_purge_failed`）する。
 *
 * @param deps - coordinatorの依存
 * @param options - 期間を待たないか、対象の局
 * @returns 組・ファイル・行ごとの数
 */
export async function purgeDetached(deps: Deps, options: PurgeOptions): Promise<PurgeSummary> {
  const { db, log, now } = deps;
  const summary: PurgeSummary = {
    sets: 0,
    purged: 0,
    files: 0,
    waiting: 0,
    rejected: 0,
    permission: 0,
    failed: 0,
    rows: 0,
  };
  // 全録の録画先のディスクが外れているあいだは、何もしない（リングが見えないだけで、なくなったのではない）
  if (deps.storageGuard !== undefined && !(await deps.storageGuard.check('ring'))) {
    log.warn(
      '録画用のディスクが見つからないので、全録から外した局のリングを片づけない（全録の録画先）',
    );
    return summary;
  }
  // このマシンにリングがない構成では、何もしない（読めないだけで、なくなったとは限らない）
  try {
    if (!(await stat(deps.ringRoot)).isDirectory()) return summary;
  } catch {
    return summary;
  }

  const ringStorages = await ringStoragesUnderRoot(deps);
  const channelRows = await db.select().from(channels);
  const touched: number[] = [];
  const liveTsFiles = new Set<string>();

  for (const storage of ringStorages) {
    const sets = await listOrphanSets(storage.path);
    for (const set of sets) {
      if (options.serviceId !== null && set.serviceId !== options.serviceId) {
        if (set.tsFile !== null) liveTsFiles.add(set.tsFile);
        continue;
      }
      summary.sets += 1;
      const channel = channelRows.find((row) => row.mirakcServiceId === set.serviceId);
      const expiresAt = detachedExpiresAt(
        new Date(set.stampSec * 1000),
        channel === undefined ? FALLBACK_RING_DAYS : Number(channel.ringDays),
      );
      if (!options.force && !isDetachedExpired(expiresAt, now())) {
        summary.waiting += 1;
        if (set.tsFile !== null) liveTsFiles.add(set.tsFile);
        continue;
      }
      // 待っている番組の確かめと削除を1つのトランザクションで行い、その間はリングの行を押さえる
      // （待ちのマーカーやコピーの状態を書く処理は、削除が済むまで待ち、そのあとは上書き済みの行として扱う）
      const tsFile = set.tsFile;
      const outcome = await db.transaction(async (tx) => {
        if (tsFile !== null) {
          await tx
            .select({ id: programMedia.id })
            .from(programMedia)
            .where(
              and(
                eq(programMedia.kind, 'broadcast'),
                eq(programMedia.status, 'detached'),
                eq(programMedia.path, tsFile),
              ),
            )
            .for('update');
          // 期間で消すときは変換を待たない（外した局の期限は変換の有無で変えない。retention.md §7.6）
          const waits = (await listRingWaits(tx, { tsFile })).filter(
            (wait) => options.force || wait.copy,
          );
          if (waits.length > 0) return { kind: 'waiting' as const, counts: countRingWaits(waits) };
        }
        const result = await purgeOrphanSet(deps.ringRoot, set);
        if (result.kind !== 'removed' || tsFile === null)
          return { kind: 'done' as const, result, gone: [] };
        const gone = await tx
          .update(programMedia)
          .set({ status: 'overwritten' })
          .where(
            and(
              eq(programMedia.kind, 'broadcast'),
              eq(programMedia.status, 'detached'),
              eq(programMedia.path, tsFile),
            ),
          )
          .returning({ programId: programMedia.programId });
        return { kind: 'done' as const, result, gone };
      });
      if (outcome.kind === 'waiting') {
        summary.waiting += 1;
        if (tsFile !== null) liveTsFiles.add(tsFile);
        log.info(
          {
            serviceId: set.serviceId,
            stampSec: set.stampSec,
            force: options.force,
            ...outcome.counts,
          },
          '全録から外した局のリングは、変換・コピーを待っている番組があるので削除しない',
        );
        continue;
      }

      const { result } = outcome;
      if (result.kind === 'removed') {
        summary.purged += 1;
        summary.files += result.files;
        log.info(
          {
            serviceId: set.serviceId,
            stampSec: set.stampSec,
            files: result.files,
            force: options.force,
          },
          '全録から外した局のリングを削除した',
        );
        summary.rows += outcome.gone.length;
        touched.push(...outcome.gone.map((row) => row.programId));
        continue;
      }
      if (set.tsFile !== null) liveTsFiles.add(set.tsFile);
      const label = channel?.name ?? `サービス${set.serviceId}`;
      if (result.kind === 'rejected') summary.rejected += 1;
      else if (result.kind === 'permission') summary.permission += 1;
      else summary.failed += 1;
      log.error(
        { serviceId: set.serviceId, stampSec: set.stampSec, result },
        '全録から外した局のリングを削除できなかった',
      );
      await raiseNotification(deps, {
        kind: 'detached_purge_failed',
        severity: 'error',
        message:
          result.kind === 'permission'
            ? `全録を解除した局（${label}）のDR（放送画質）を削除できませんでした。全録の録画先に書き込む権限を確認してください。`
            : `全録を解除した局（${label}）のDR（放送画質）を削除できませんでした。全録の録画先の設定を確認してください。`,
        payload: { serviceId: set.serviceId, stampSec: set.stampSec, result: result.kind },
        dedupeKey: `detached_purge_failed:${set.serviceId}.${set.stampSec}`,
        once: true,
      });
    }
  }

  // ファイルがなくなっているのに「全録から外した局の放送画質」のままの行（手で削除された、など）を直す
  const orphaned = await db
    .select({ id: programMedia.id, programId: programMedia.programId, path: programMedia.path })
    .from(programMedia)
    .where(
      and(
        eq(programMedia.kind, 'broadcast'),
        eq(programMedia.status, 'detached'),
        isNull(programMedia.deletedAt),
      ),
    );
  for (const row of orphaned) {
    if (row.path !== null && liveTsFiles.has(row.path)) continue;
    if (
      row.path !== null &&
      (await stat(row.path).then(
        () => true,
        () => false,
      ))
    )
      continue;
    await db.update(programMedia).set({ status: 'overwritten' }).where(eq(programMedia.id, row.id));
    summary.rows += 1;
    touched.push(row.programId);
  }
  await notifyKeepCopyChanges(deps, await refreshKeepCopyStates(db, touched));
  return summary;
}
