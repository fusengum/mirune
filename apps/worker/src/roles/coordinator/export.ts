/**
 * 録画の書き出しの突き合わせと登録。書き出すべき実体に`export_files`の行を作ってexportキューに積み、
 * 取り下げ、失敗の積み直し、書き出し先の状態と空きの測定、書き出し済みのファイルの定期の確認と、
 * 書き出し先ごとの通知（見つからない・戻った・空きの不足・ファイルが見つからない・失敗）を行う。
 *
 * ジョブを積むのは{@link syncExports}（突き合わせのたびに呼ぶ）。何度呼んでも同じ結果になる。
 *
 * @see docs/design/export.md §3、§6、§7、§8.3
 * @module
 */
import { type Queue, QueueEvents } from 'bullmq';
import { and, desc, eq, inArray, lt, ne } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import {
  type Database,
  type WantedExport,
  exportFiles,
  exportTargets,
  jobs,
  keeps,
  loadExportCandidates,
  programMedia,
  programs,
  readSetting,
  selectWanted,
} from '@mirune/shared/db';
import {
  EXPORT_PRIORITY_NO_EXPIRY,
  EXPORT_SPACE_MARGIN_BYTES,
  type ExportTargetState,
  exportPriority,
  judgeExportCheck,
  judgeExportNotices,
} from '@mirune/shared/domain';
import { exportRelPath } from '@mirune/shared/download/export-name';
import {
  BULL_PREFIX,
  type ExportPayload,
  type RegistryPayload,
  exportPayloadSchema,
  jobIds,
  queueNames,
  redisKeys,
} from '@mirune/shared/queue';
import type { ExportDirStatus } from '../../adapters/export-target';
import { DAY_MS, type Deps } from './deps';
import {
  exportFailedMessage,
  exportFilesLostMessage,
  exportTargetFullMessage,
  exportTargetMissingMessage,
  exportTargetRecoveredMessage,
} from './notify-messages';
import { raiseNotification } from './notify';

/** 失敗した行を積み直すまで */
const RETRY_FAILED_AFTER_MS = DAY_MS;
/** 書き出す前に元が消えた行を残す期間 */
const MISSED_KEEP_MS = 30 * DAY_MS;
/** 実体がもうない状態 */
const GONE_STATUSES = ['expired', 'deleted', 'overwritten'];
/** 保存先のファイルを読める状態 */
const READABLE_STATUSES = ['ready', 'copied', 'recorded'];

type Target = typeof exportTargets.$inferSelect;

/** {@link syncExports}の結果 */
export interface ExportSyncSummary {
  /** 新しく積んだジョブの数 */
  enqueued: number;
  /** 元が消えて`missed`にした行の数 */
  missed: number;
  /** 残してからの待ち時間が過ぎていないため、まだ行を作らなかった数 */
  waiting: number;
}

const rowsOf = (db: Database) =>
  db
    .select({
      file: exportFiles,
      status: programMedia.status,
      deletedAt: programMedia.deletedAt,
    })
    .from(exportFiles)
    .innerJoin(programMedia, eq(programMedia.id, exportFiles.mediaId));

/**
 * 書き出し先の状態と空きを書く。`state_since`は状態が変わったときのみ。
 *
 * @param deps coordinatorの依存
 * @param target 書き出し先
 * @param state 新しい状態
 * @param space 空きと全体の大きさ（測れなければnull）
 */
async function setTargetState(
  deps: Deps,
  target: Target,
  state: ExportTargetState,
  space: { free: number; total: number } | null,
): Promise<void> {
  const now = deps.now();
  if (state !== target.state) {
    deps.log.info({ targetId: target.id, state }, '書き出し先の状態が変わった');
  }
  await deps.db
    .update(exportTargets)
    .set({
      state,
      ...(state === target.state ? {} : { stateSince: now }),
      ...(space === null
        ? {}
        : { freeBytes: space.free, totalBytes: space.total, measuredAt: now }),
    })
    .where(eq(exportTargets.id, target.id));
}

/**
 * 書き出し先ごとに書き出すべき実体を突き合わせて、行を作り、exportキューに積む。
 * 書き出し用の置き場所がない構成では、何もしない。
 *
 * @param deps coordinatorの依存
 * @returns 積んだ数、`missed`にした数、待っている数
 */
export async function syncExports(deps: Deps): Promise<ExportSyncSummary> {
  const summary: ExportSyncSummary = { enqueued: 0, missed: 0, waiting: 0 };
  const { db, log, exportTargets: adapter } = deps;
  if (adapter === undefined) return summary;
  const now = deps.now();

  await db
    .delete(exportFiles)
    .where(
      and(
        eq(exportFiles.state, 'missed'),
        lt(exportFiles.updatedAt, new Date(now.getTime() - MISSED_KEEP_MS)),
      ),
    );
  // 失敗した行は、1日たったら待ちに戻す。同じIDで積み直せるよう、失敗のジョブは消す
  const retried = await db
    .update(exportFiles)
    .set({ state: 'pending', attempts: 0, error: null })
    .where(
      and(
        eq(exportFiles.state, 'failed'),
        lt(exportFiles.updatedAt, new Date(now.getTime() - RETRY_FAILED_AFTER_MS)),
      ),
    )
    .returning({ targetId: exportFiles.targetId, mediaId: exportFiles.mediaId });
  for (const row of retried) {
    await deps.queues.export.remove(jobIds.export(row.targetId, row.mediaId));
  }

  const targets = await db.select().from(exportTargets);
  const activeIds = new Set(
    (await deps.queues.export.getJobs(['active'])).flatMap((job) =>
      job.id === undefined ? [] : [job.id],
    ),
  );
  await repairOpenStates(deps, activeIds);

  // 元が消えた行。コピー中のものは、開いたファイルから読み続けるので、そのままにする
  for (const { file, status, deletedAt } of await rowsOf(db)) {
    if (deletedAt === null && !GONE_STATUSES.includes(status)) continue;
    if (['done', 'missed', 'lost'].includes(file.state)) continue;
    if (activeIds.has(jobIds.export(file.targetId, file.mediaId))) continue;
    if (file.state === 'skipped') {
      await db.delete(exportFiles).where(eq(exportFiles.id, file.id));
      continue;
    }
    // コピーし直す前に元も消えた行は、失われたものとして残す
    const state = file.recopiedAt === null ? 'missed' : 'lost';
    await db.update(exportFiles).set({ state }).where(eq(exportFiles.id, file.id));
    log.info({ targetId: file.targetId, mediaId: file.mediaId, state }, '書き出す前に元が消えた');
    if (state === 'missed') summary.missed += 1;
  }

  const storeMode = await readSetting(db, 'store.mode');
  const delayMs = (await readSetting(db, 'keep_copy.start_delay_minutes')) * 60_000;
  const maxMbPerSec = await readSetting(db, 'export.max_mb_per_sec');
  const candidates = await loadExportCandidates(db);
  const kept = new Set(
    (await db.select({ programId: keeps.programId }).from(keeps)).map((row) => row.programId),
  );
  const wantedByTarget = new Map<number, Map<number, WantedExport>>();
  const everything = new Map<number, WantedExport>();
  for (const candidate of candidates) {
    for (const media of [candidate.broadcast, candidate.converted]) {
      if (media !== null) everything.set(media.id, { candidate, media, skip: false });
    }
  }
  let wakeInMs: number | null = null;

  for (const target of targets) {
    const rows = await rowsOf(db).where(eq(exportFiles.targetId, target.id));
    const wanted = new Map(
      selectWanted(target, candidates, storeMode).map((item) => [item.media.id, item]),
    );
    wantedByTarget.set(target.id, wanted);
    for (const { file, status, deletedAt } of rows) {
      if (['done', 'missed', 'lost'].includes(file.state)) continue;
      // コピーし直す行は、今の対象の決まりに合わなくても（残すのをやめた、など）コピーする
      if (file.recopiedAt !== null) {
        const found = everything.get(file.mediaId);
        if (found !== undefined && !wanted.has(file.mediaId)) wanted.set(file.mediaId, found);
        continue;
      }
      const item = wanted.get(file.mediaId);
      // 残すのをやめた（コピー中も止める）。中身の設定が変わって対象でなくなった
      const released = target.scope === 'kept' && !kept.has(file.programId);
      const unwanted =
        item === undefined &&
        file.state !== 'copying' &&
        deletedAt === null &&
        READABLE_STATUSES.includes(status);
      if (released || unwanted) {
        await db.delete(exportFiles).where(eq(exportFiles.id, file.id));
      } else if (file.state === 'skipped' && item?.skip === false) {
        await db.update(exportFiles).set({ state: 'pending' }).where(eq(exportFiles.id, file.id));
      }
    }
    if (!target.enabled) continue;
    const known = new Set(rows.map((row) => row.file.mediaId));
    for (const item of wanted.values()) {
      if (known.has(item.media.id)) continue;
      const keep = item.candidate.keep;
      // 残してから少し待つ（すぐ「やめる」と言われることがある）
      if (target.scope === 'kept' && keep !== null) {
        const wait = keep.createdAt.getTime() + delayMs - now.getTime();
        if (wait > 0) {
          summary.waiting += 1;
          wakeInMs = wakeInMs === null ? wait : Math.min(wakeInMs, wait);
          continue;
        }
      }
      await db
        .insert(exportFiles)
        .values({
          targetId: target.id,
          mediaId: item.media.id,
          programId: item.candidate.program.id,
          state: item.skip ? 'skipped' : 'pending',
        })
        .onConflictDoNothing();
    }
  }

  await cancelStaleExports(deps);

  for (const target of targets) {
    if (!target.enabled) continue;
    const { enqueued, state } = await enqueueTarget(
      deps,
      target,
      wantedByTarget.get(target.id) ?? new Map<number, WantedExport>(),
      maxMbPerSec,
    );
    summary.enqueued += enqueued;
    // 外れている書き出し先では確かめない（外れたNASのファイルを「消えた」と見なさない）
    if (state === 'ok') await checkTarget(deps, target);
    await noticeTarget(deps, target.id);
  }

  if (wakeInMs !== null) {
    await deps.queues.reconcile
      .add('reconcile', { recorder: null }, { jobId: jobIds.exportWake, delay: wakeInMs + 1_000 })
      .catch((error: unknown) => {
        log.warn({ err: error }, '書き出しの開始の合図を積めなかった');
      });
  }
  return summary;
}

/**
 * 行がなくなった（または一時停止した）書き出しのジョブを外す。実行中のジョブには止めるシグナルを出す。
 *
 * @param deps coordinatorの依存
 */
async function cancelStaleExports(deps: Deps): Promise<void> {
  const rows = await deps.db
    .select({ file: exportFiles, enabled: exportTargets.enabled })
    .from(exportFiles)
    .innerJoin(exportTargets, eq(exportTargets.id, exportFiles.targetId))
    .where(inArray(exportFiles.state, ['pending', 'copying']));
  const all = new Set(rows.map(({ file }) => jobIds.export(file.targetId, file.mediaId)));
  const enabled = new Set(
    rows.filter((row) => row.enabled).map(({ file }) => jobIds.export(file.targetId, file.mediaId)),
  );
  const forget = async (jobId: string) => {
    await deps.db
      .update(jobs)
      .set({ state: 'cancelled', finishedAt: deps.now() })
      .where(
        and(
          eq(jobs.bullmqJobId, jobId),
          eq(jobs.kind, 'export'),
          inArray(jobs.state, ['queued', 'active']),
        ),
      );
  };
  for (const job of await deps.queues.export.getJobs(['waiting', 'prioritized', 'delayed'])) {
    const id = jobIds.export(job.data.targetId, job.data.mediaId);
    if (enabled.has(id)) continue;
    try {
      await job.remove();
    } catch {
      continue; // 取り下げる間に動き出した。次の回で止めるシグナルを出す
    }
    await forget(id);
  }
  for (const job of await deps.queues.export.getJobs(['active'])) {
    const { targetId, mediaId } = job.data;
    const id = jobIds.export(targetId, mediaId);
    if (all.has(id)) continue;
    await deps.redis.set(redisKeys.exportCancel(targetId, mediaId), '1', 'EX', 600);
    await forget(id);
  }
}

/**
 * `export_files`とjobsの進行中・待ちの印を、BullMQで実際に動いているかに合わせる。
 * workerが落ちて止まったジョブ（stalled）が待ちに戻ったのに、行が`copying`・jobsが`active`のまま残るのを直す
 * （イベントは、coordinatorが止まっている間の分を受け取れない）。逆に、動いているのに待ちのままの行も直す。
 *
 * @param deps coordinatorの依存
 * @param activeIds BullMQで実行中のジョブのID
 */
export async function repairOpenStates(deps: Deps, activeIds: ReadonlySet<string>): Promise<void> {
  const { db, log } = deps;
  const open = await db
    .select({
      id: exportFiles.id,
      targetId: exportFiles.targetId,
      mediaId: exportFiles.mediaId,
      state: exportFiles.state,
    })
    .from(exportFiles)
    .where(inArray(exportFiles.state, ['pending', 'copying']));
  const toPending: number[] = [];
  const toCopying: number[] = [];
  for (const row of open) {
    const active = activeIds.has(jobIds.export(row.targetId, row.mediaId));
    if (row.state === 'copying' && !active) toPending.push(row.id);
    if (row.state === 'pending' && active) toCopying.push(row.id);
  }
  if (toPending.length > 0) {
    await db
      .update(exportFiles)
      .set({ state: 'pending' })
      .where(and(inArray(exportFiles.id, toPending), eq(exportFiles.state, 'copying')));
    log.info(
      { count: toPending.length },
      '動いていないのにコピー中のままの書き出しを、待ちに戻した',
    );
  }
  if (toCopying.length > 0) {
    await db
      .update(exportFiles)
      .set({ state: 'copying' })
      .where(and(inArray(exportFiles.id, toCopying), eq(exportFiles.state, 'pending')));
  }

  const history = await db
    .select({ id: jobs.id, bullmqJobId: jobs.bullmqJobId, state: jobs.state })
    .from(jobs)
    .where(and(eq(jobs.kind, 'export'), inArray(jobs.state, ['queued', 'active'])));
  const stale = history.filter((row) => row.state === 'active' && !activeIds.has(row.bullmqJobId));
  const started = history.filter((row) => row.state === 'queued' && activeIds.has(row.bullmqJobId));
  if (stale.length > 0) {
    await db
      .update(jobs)
      .set({ state: 'queued', metrics: null })
      .where(
        and(
          inArray(
            jobs.id,
            stale.map((row) => row.id),
          ),
          eq(jobs.state, 'active'),
        ),
      );
  }
  if (started.length > 0) {
    await db
      .update(jobs)
      .set({ state: 'active' })
      .where(
        and(
          inArray(
            jobs.id,
            started.map((row) => row.id),
          ),
          eq(jobs.state, 'queued'),
        ),
      );
  }
}

/**
 * 見つからない・空きが足りない書き出し先の、まだ動いていないジョブをキューから外す（行は待ちのまま）。
 * 外れたNASに向けて、ジョブが1分ごとに目印を確かめ直し続けるのを防ぐ。戻れば{@link enqueueTarget}が積み直す。
 *
 * @param deps coordinatorの依存
 * @param targetId 書き出し先の番号
 */
async function withdrawQueued(deps: Deps, targetId: number): Promise<void> {
  for (const job of await deps.queues.export.getJobs(['waiting', 'prioritized', 'delayed'])) {
    if (job.data.targetId !== targetId) continue;
    await job.remove().catch(() => undefined); // 外す間に動き出したものは、ジョブが目印を見て後へ回す
  }
}

/**
 * 書き出し先の状態と失敗の行から、通知を出す（docs/design/export.md §6.4、§8.3）。
 * 通知を出せたら（または同じ回の通知がすでに出ていたら）、出した時刻を書き出し先に書く。
 *
 * @param deps coordinatorの依存
 * @param targetId 書き出し先の番号
 */
async function noticeTarget(deps: Deps, targetId: number): Promise<void> {
  const { db } = deps;
  const [target] = await db.select().from(exportTargets).where(eq(exportTargets.id, targetId));
  if (target === undefined) return;
  const now = deps.now();
  const counts = await db
    .select({ state: exportFiles.state, programName: programs.name, startAt: programs.startAt })
    .from(exportFiles)
    .innerJoin(programs, eq(programs.id, exportFiles.programId))
    .where(
      and(
        eq(exportFiles.targetId, targetId),
        inArray(exportFiles.state, ['pending', 'copying', 'failed']),
      ),
    )
    .orderBy(desc(programs.startAt));
  const waiting = counts.filter((row) => row.state !== 'failed').length;
  const failed = counts.filter((row) => row.state === 'failed');
  const missingNotifyHours = await readSetting(db, 'export.missing_notify_hours');
  const notices = judgeExportNotices({
    state: target.state,
    stateSince: target.stateSince,
    missingNotifiedAt: target.missingNotifiedAt,
    fullNotifiedAt: target.fullNotifiedAt,
    failedNotifiedAt: target.failedNotifiedAt,
    failedCount: failed.length,
    missingNotifyHours,
    now,
  });
  const since = (target.stateSince ?? now).getTime();
  const payload = { targetId };
  const sent = async (
    input: Omit<Parameters<typeof raiseNotification>[1], 'payload'>,
    extra: Record<string, unknown> = {},
  ) =>
    (await raiseNotification(deps, { ...input, payload: { ...payload, ...extra } })) !== 'failed';

  if (
    notices.missing &&
    (await sent(
      {
        kind: 'export_target_missing',
        severity: 'warning',
        message: exportTargetMissingMessage({
          targetName: target.name,
          hours: missingNotifyHours,
          waiting,
        }),
        dedupeKey: `export_target_missing:${targetId}:${since}`,
      },
      { waiting },
    ))
  ) {
    await db
      .update(exportTargets)
      .set({ missingNotifiedAt: now })
      .where(eq(exportTargets.id, targetId));
    deps.log.warn({ targetId }, '書き出し先が見つからないことを通知した');
  }
  if (
    notices.recovered &&
    (await sent(
      {
        kind: 'export_target_recovered',
        severity: 'info',
        message: exportTargetRecoveredMessage({ targetName: target.name, waiting }),
        dedupeKey: `export_target_recovered:${targetId}:${target.missingNotifiedAt?.getTime() ?? 0}`,
      },
      { waiting },
    ))
  ) {
    await db
      .update(exportTargets)
      .set({ missingNotifiedAt: null })
      .where(eq(exportTargets.id, targetId));
  }
  if (
    notices.full &&
    (await sent(
      {
        kind: 'export_target_full',
        severity: 'warning',
        message: exportTargetFullMessage({ targetName: target.name, freeBytes: target.freeBytes }),
        dedupeKey: `export_target_full:${targetId}:${since}`,
      },
      { freeBytes: target.freeBytes },
    ))
  ) {
    await db
      .update(exportTargets)
      .set({ fullNotifiedAt: now })
      .where(eq(exportTargets.id, targetId));
  }
  const newest = failed[0];
  if (
    notices.failed &&
    newest !== undefined &&
    (await sent(
      {
        kind: 'export_failed',
        severity: 'error',
        message: exportFailedMessage({
          targetName: target.name,
          count: failed.length,
          newestProgramName: newest.programName,
        }),
        dedupeKey: `export_failed:${targetId}:${now.getTime()}`,
      },
      { count: failed.length },
    ))
  ) {
    await db
      .update(exportTargets)
      .set({ failedNotifiedAt: now })
      .where(eq(exportTargets.id, targetId));
  }
}

/**
 * 書き出し先を確かめて状態と空きを書き、待ちの行を積む。
 *
 * @param deps coordinatorの依存
 * @param target 書き出し先
 * @param wanted この書き出し先が書き出すべき実体
 * @param maxMbPerSec 速さの上限
 * @returns 積んだ数と、書き出し先の状態
 */
async function enqueueTarget(
  deps: Deps,
  target: Target,
  wanted: ReadonlyMap<number, WantedExport>,
  maxMbPerSec: number,
): Promise<{ enqueued: number; state: ExportTargetState }> {
  const { db, log, queues, exportTargets: adapter } = deps;
  if (adapter === undefined) return { enqueued: 0, state: 'missing' };
  const marker = { installId: deps.installId ?? '', target: target.uuid };
  let status: ExportDirStatus;
  try {
    status = await adapter.check(target.dir);
  } catch (error) {
    log.warn({ err: error, targetId: target.id }, '書き出し先を確認できなかった');
    status = { exists: false };
  }
  if (
    !status.exists ||
    status.marker?.target !== marker.target ||
    status.marker.installId !== marker.installId
  ) {
    await setTargetState(deps, target, 'missing', null);
    await withdrawQueued(deps, target.id);
    return { enqueued: 0, state: 'missing' };
  }

  const rows = await db.select().from(exportFiles).where(eq(exportFiles.targetId, target.id));
  const open = rows.filter((row) => row.state === 'pending' || row.state === 'copying');
  await adapter
    .clean(
      target.dir,
      marker,
      open.map((row) => row.id),
    )
    .catch((error: unknown) => {
      log.warn({ err: error, targetId: target.id }, '作業用のファイルを削除できなかった');
    });

  const items = open
    .flatMap((row) => {
      const item = wanted.get(row.mediaId);
      return item === undefined ? [] : [{ row, item }];
    })
    .sort(
      (a, b) =>
        (a.item.candidate.keep?.createdAt.getTime() ?? 0) -
          (b.item.candidate.keep?.createdAt.getTime() ?? 0) || a.row.id - b.row.id,
    );
  const sizes = items.map(({ item }) => item.media.sizeBytes ?? 0);
  const smallest = sizes.length === 0 ? 0 : Math.min(...sizes);
  const full = status.free < smallest + EXPORT_SPACE_MARGIN_BYTES;
  await setTargetState(deps, target, full ? 'full' : 'ok', status);
  if (full) {
    await withdrawQueued(deps, target.id);
    return { enqueued: 0, state: 'full' };
  }

  let enqueued = 0;
  for (const { row, item } of items) {
    const { media, candidate } = item;
    const id = jobIds.export(target.id, media.id);
    const existing = await queues.export.getJob(id);
    if (existing !== undefined) {
      const state = await existing.getState();
      if (state === 'failed') {
        await db
          .update(exportFiles)
          .set({ state: 'failed', attempts: existing.attemptsMade, error: existing.failedReason })
          .where(eq(exportFiles.id, row.id));
        continue;
      }
      if (state !== 'completed') continue;
      await existing.remove();
    }
    // 実行中のジョブがないのに進行中の行（workerが落ちた、あとに回された）は、待ちに戻す
    if (row.state === 'copying') {
      await db.update(exportFiles).set({ state: 'pending' }).where(eq(exportFiles.id, row.id));
    }
    const size = media.sizeBytes ?? 0;
    if (status.free < size + EXPORT_SPACE_MARGIN_BYTES) continue;
    if (media.path === null || media.storagePath === null) {
      log.warn({ mediaId: media.id }, '書き出しに必要な情報が足りない');
      continue;
    }
    const taken = rows.flatMap((other) =>
      other.id === row.id || other.relPath === null ? [] : [other.relPath],
    );
    const payload: ExportPayload = exportPayloadSchema.parse({
      targetId: target.id,
      targetUuid: target.uuid,
      dir: target.dir,
      mediaId: media.id,
      programId: candidate.program.id,
      fileId: row.id,
      sourcePath: media.path,
      sourceStoragePath: media.storagePath,
      relPath: exportRelPath({
        layout: target.layout,
        seriesName: candidate.seriesName,
        channelName: candidate.channelName,
        programName: candidate.program.name,
        startAt: candidate.program.startAt,
        broadcast: media.kind === 'broadcast',
      }),
      taken,
      maxMbPerSec,
    });
    const priority =
      target.scope === 'kept' || candidate.keep !== null
        ? EXPORT_PRIORITY_NO_EXPIRY
        : exportPriority(media.expiresAt);
    const [history] = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.bullmqJobId, id),
          eq(jobs.kind, 'export'),
          inArray(jobs.state, ['queued', 'active']),
        ),
      );
    if (history === undefined) {
      await db.insert(jobs).values({
        kind: 'export',
        programId: candidate.program.id,
        mediaId: media.id,
        queue: queueNames.export,
        bullmqJobId: id,
        priority,
      });
    }
    await deps.redis.del(redisKeys.exportCancel(target.id, media.id));
    await queues.export.add('export', payload, { jobId: id, priority });
    enqueued += 1;
    log.info({ targetId: target.id, mediaId: media.id, priority }, '録画の書き出しを積んだ');
  }
  return { enqueued, state: 'ok' };
}

/**
 * 前回の確認から`export.check_interval_hours`が過ぎていれば、書き出し済みのファイルがあるかを大きさで確かめる。
 * ないものは、元があれば待ちに戻し、なければ`lost`にする。見つからないものがあれば`export_files_lost`を通知する。
 *
 * @param deps coordinatorの依存
 * @param target 利用できる状態の書き出し先
 */
async function checkTarget(deps: Deps, target: Target): Promise<void> {
  const { db, log, exportTargets: adapter } = deps;
  if (adapter === undefined) return;
  const now = deps.now();
  const interval = (await readSetting(db, 'export.check_interval_hours')) * 3_600_000;
  if (target.checkedAt !== null && now.getTime() - target.checkedAt.getTime() < interval) return;
  const rows = (
    await rowsOf(db).where(and(eq(exportFiles.targetId, target.id), eq(exportFiles.state, 'done')))
  ).flatMap((row) => (row.file.relPath === null ? [] : [{ ...row, relPath: row.file.relPath }]));
  if (rows.length === 0) return;

  let sizes: (number | null)[];
  try {
    sizes = await adapter.sizes(
      target.dir,
      { installId: deps.installId ?? '', target: target.uuid },
      rows.map((row) => row.relPath),
    );
  } catch (error) {
    log.warn({ err: error, targetId: target.id }, '書き出し済みのファイルを確かめられなかった');
    return;
  }
  const plan = judgeExportCheck(
    rows.map(({ file, status, deletedAt }, i) => ({
      id: file.id,
      sizeBytes: file.sizeBytes,
      foundBytes: sizes[i] ?? null,
      source:
        deletedAt !== null || GONE_STATUSES.includes(status)
          ? 'gone'
          : READABLE_STATUSES.includes(status)
            ? 'ready'
            : 'wait',
    })),
  );
  const stillDone = (ids: number[]) =>
    and(inArray(exportFiles.id, ids), eq(exportFiles.state, 'done'));
  if (plan.present.length > 0) {
    await db.update(exportFiles).set({ checkedAt: now }).where(stillDone(plan.present));
  }
  if (plan.recopy.length > 0) {
    await db
      .update(exportFiles)
      .set({
        state: 'pending',
        relPath: null,
        sha256: null,
        verifiedAt: null,
        verifyMode: null,
        attempts: 0,
        error: null,
        recopiedAt: now,
      })
      .where(stillDone(plan.recopy));
  }
  if (plan.lost.length > 0) {
    await db.update(exportFiles).set({ state: 'lost' }).where(stillDone(plan.lost));
  }
  await db
    .update(exportTargets)
    .set({ checkedAt: now, suspectCount: plan.suspect ? plan.missing : null })
    .where(eq(exportTargets.id, target.id));
  const counts = {
    targetId: target.id,
    checked: rows.length,
    missing: plan.missing,
    recopy: plan.recopy.length,
    lost: plan.lost.length,
  };
  if (plan.suspect) {
    log.warn(counts, '多くのファイルが見つからない。フォルダーの取り違えを疑い、行を変えない');
  } else {
    log.info(counts, '書き出し済みのファイルを確かめた');
  }
  if (plan.missing === 0) return;
  // 確認は書き出し先ごとに設定の間隔（既定24時間）に1回なので、通知も1回の確認に1回
  await raiseNotification(deps, {
    kind: 'export_files_lost',
    severity: 'warning',
    message: exportFilesLostMessage({
      targetName: target.name,
      missing: plan.missing,
      recopy: plan.recopy.length,
      lost: plan.lost.length,
      suspect: plan.suspect,
    }),
    payload: { ...counts, suspect: plan.suspect },
    dedupeKey: `export_files_lost:${target.id}:${now.getTime()}`,
  });
}

/**
 * encoderの書き出しの結果を登録する。`done`の行は書き換えない。行がない（取り下げた）ときは何もしない。
 *
 * @param deps coordinatorの依存
 * @param payload `register-export`のペイロード
 */
export async function registerExport(
  deps: Deps,
  payload: Extract<RegistryPayload, { kind: 'register-export' }>,
): Promise<void> {
  const { db, now } = deps;
  const { targetId, mediaId, result } = payload;
  const where = and(
    eq(exportFiles.targetId, targetId),
    eq(exportFiles.mediaId, mediaId),
    ne(exportFiles.state, 'done'),
  );
  if (result.outcome === 'missed') {
    await db.update(exportFiles).set({ state: 'missed' }).where(where);
    return;
  }
  // 同じ大きさの別の番組が同じ名前になったときは、名前を持たせない（名前は一意）
  const [used] = await db
    .select({ id: exportFiles.id })
    .from(exportFiles)
    .where(
      and(
        eq(exportFiles.targetId, targetId),
        eq(exportFiles.relPath, result.relPath),
        ne(exportFiles.mediaId, mediaId),
      ),
    );
  await db
    .update(exportFiles)
    .set({
      state: 'done',
      relPath: used === undefined ? result.relPath : null,
      sizeBytes: result.sizeBytes,
      sha256: result.sha256,
      error: null,
      exportedAt: now(),
      verifiedAt: result.verifyMode === null ? null : now(),
      verifyMode: result.verifyMode,
    })
    .where(where);
}

/**
 * 書き出しのジョブの状態を、`export_files`とjobsに反映する。取りこぼしは{@link syncExports}が拾う。
 *
 * @param deps coordinatorの依存
 * @param connection QueueEventsに使うRedisの接続
 * @returns 購読を止める関数を持つオブジェクト
 */
export function startExportMirror(deps: Deps, connection: Redis): { stop: () => Promise<void> } {
  const { db, log } = deps;
  const queue: Queue<ExportPayload> = deps.queues.export;
  const events = new QueueEvents(queueNames.export, { connection, prefix: BULL_PREFIX });

  // イベントの順に反映する（止まったジョブが待ちに戻ってすぐ動き出したとき、「待ち」が「コピー中」を上書きしないように）
  let chain: Promise<void> = Promise.resolve();
  const mirror = (
    jobId: string,
    run: (job: NonNullable<Awaited<ReturnType<typeof queue.getJob>>>) => Promise<void>,
  ) => {
    chain = chain
      .then(async () => {
        const job = await queue.getJob(jobId);
        if (job !== undefined) await run(job);
      })
      .catch((error: unknown) => {
        log.error({ err: error, jobId }, '書き出しの状態を反映できなかった');
      });
  };
  const rowOf = ({ targetId, mediaId }: ExportPayload) =>
    and(eq(exportFiles.targetId, targetId), eq(exportFiles.mediaId, mediaId));
  const historyOf = (jobId: string) =>
    and(
      eq(jobs.bullmqJobId, jobId),
      eq(jobs.kind, 'export'),
      inArray(jobs.state, ['queued', 'active']),
    );

  events.on('active', ({ jobId }) => {
    mirror(jobId, async (job) => {
      await db
        .update(exportFiles)
        .set({ state: 'copying' })
        .where(and(rowOf(job.data), eq(exportFiles.state, 'pending')));
      await db
        .update(jobs)
        .set({ state: 'active', attempt: job.attemptsMade + 1, startedAt: deps.now() })
        .where(historyOf(jobId));
    });
  });
  events.on('progress', ({ jobId, data }) => {
    if (typeof data !== 'number') return;
    db.update(jobs)
      .set({
        metrics: { progress: { percent: data, etaSec: null, at: deps.now().toISOString() } },
      })
      .where(historyOf(jobId))
      .catch((error: unknown) => {
        log.error({ err: error, jobId }, '書き出しの進み具合を反映できなかった');
      });
  });
  events.on('completed', ({ jobId }) => {
    mirror(jobId, async (job) => {
      const cancelled = (job.returnvalue as { cancelled?: boolean } | null)?.cancelled === true;
      await db
        .update(jobs)
        .set({
          state: cancelled ? 'cancelled' : 'completed',
          finishedAt: deps.now(),
          metrics: null,
        })
        .where(historyOf(jobId));
    });
  });
  /**
   * 実行中でなくなった（あとに回した、止まって待ちに戻った）ジョブの行を、待ちに戻す。
   *
   * @param jobId BullMQのジョブのID
   */
  const backToQueued = (jobId: string) => {
    mirror(jobId, async (job) => {
      await db
        .update(exportFiles)
        .set({ state: 'pending' })
        .where(and(rowOf(job.data), eq(exportFiles.state, 'copying')));
      await db.update(jobs).set({ state: 'queued', metrics: null }).where(historyOf(jobId));
    });
  };
  events.on('delayed', ({ jobId }) => {
    backToQueued(jobId);
  });
  // workerが落ちて止まったジョブは、BullMQが実行中から待ちに戻す（waitingのprevがactive。stalledも続けて出る）
  events.on('waiting', ({ jobId, prev }) => {
    if (prev === 'active') backToQueued(jobId);
  });
  events.on('stalled', ({ jobId }) => {
    backToQueued(jobId);
  });
  events.on('failed', ({ jobId, failedReason }) => {
    mirror(jobId, async (job) => {
      const final = (await job.getState()) === 'failed';
      await db
        .update(exportFiles)
        .set({
          state: final ? 'failed' : 'pending',
          attempts: job.attemptsMade,
          error: failedReason,
        })
        .where(and(rowOf(job.data), inArray(exportFiles.state, ['pending', 'copying'])));
      await db
        .update(jobs)
        .set({
          state: final ? 'failed' : 'queued',
          attempt: job.attemptsMade,
          error: failedReason,
          metrics: null,
          ...(final ? { finishedAt: deps.now() } : {}),
        })
        .where(historyOf(jobId));
    });
  });

  return {
    stop: async () => {
      await events.close();
      await chain;
    },
  };
}

/**
 * 突き合わせから呼ぶ{@link syncExports}。応答しない書き出し先で突き合わせを待たせないよう、結果を待たずに
 * 1つずつ動かす。動いている間に呼ばれたら、終わってからもう1回動かす。
 *
 * @param deps coordinatorの依存
 * @returns 動かす関数と、終わりを待つ関数
 */
export function createExportSync(deps: Deps): { run: () => void; idle: () => Promise<void> } {
  let running: Promise<void> | null = null;
  let again = false;
  const run = (): void => {
    if (running !== null) {
      again = true;
      return;
    }
    running = syncExports(deps)
      .then(() => undefined)
      .catch((error: unknown) => {
        deps.log.error({ err: error }, '録画の書き出しを積めなかった');
      })
      .finally(() => {
        running = null;
        if (again) {
          again = false;
          run();
        }
      });
  };
  return { run, idle: () => running ?? Promise.resolve() };
}
