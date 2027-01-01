/**
 * encoderの、録画の書き出し（exportキュー）のworker。このMirune全体で1本ずつ、残すコピーに譲って動かす。
 * 全録の書き込みが遅れている印（`mirune:store-copy:hold`）がある間は、始めずに待ち、コピー中なら止めて待つ。
 *
 * @see docs/design/export.md §6.2
 * @module
 */
import { type Job, DelayedError, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import {
  BULL_PREFIX,
  CONVERT_BACKOFF_TYPE,
  type ExportPayload,
  type MiruneQueues,
  convertBackoffDelayMs,
  exportPayloadSchema,
  queueNames,
  redisKeys,
} from '@mirune/shared/queue';
import { createExportTargets } from '../../adapters/export-target';
import type { StorageMarkerGuard } from '../../adapters/storage-marker';
import { ExportCancelled, runExport } from '../../jobs/export';
import { RetryLater } from '../../jobs/convert';

/** 残すコピーがある間、あとに回す時間（ミリ秒） */
const YIELD_DELAY_MS = 60_000;
/** workerを止めるときに、あとに回す時間（ミリ秒） */
const STOP_DELAY_MS = 10_000;

/**
 * exportキューのworkerを起動する。
 *
 * @param options 接続、置き場所、ログ、停止のシグナル
 * @returns BullMQのWorker
 */
export function startExportWorker(options: {
  redis: Redis;
  queues: MiruneQueues;
  exportDir: string;
  installId: string;
  archiveRoot: string;
  storageGuard: StorageMarkerGuard;
  backoffBaseMs: number;
  log: Logger;
  stopSignal: AbortSignal;
}): Worker<ExportPayload> {
  const { redis, queues, log, stopSignal } = options;
  const targets = createExportTargets({ exportDir: options.exportDir });
  queues.export.setGlobalConcurrency(1).catch((error: unknown) => {
    log.warn({ err: error }, '書き出しの同時数（キュー全体）を設定できなかった');
  });
  const worker = new Worker<ExportPayload>(
    queueNames.export,
    async (job: Job<ExportPayload>, token?: string) => {
      const payload = exportPayloadSchema.parse(job.data);
      const later = async (delayMs: number): Promise<never> => {
        await job.moveToDelayed(Date.now() + delayMs, token);
        throw new DelayedError();
      };
      const keepCopies = await queues.keepCopy.getJobCounts('active', 'waiting', 'prioritized');
      if (Object.values(keepCopies).some((count) => count > 0)) return later(YIELD_DELAY_MS);
      try {
        return await runExport(
          {
            registry: queues.registry,
            targets,
            archiveRoot: options.archiveRoot,
            installId: options.installId,
            storageGuard: options.storageGuard,
            log,
            signal: stopSignal,
            isCancelled: async () =>
              (await redis.exists(redisKeys.exportCancel(payload.targetId, payload.mediaId))) > 0,
            // 全録の書き込みが遅れている印（coordinatorのhealthが置く）
            isHeld: async () => (await redis.exists(redisKeys.storeCopyHold)) > 0,
            onProgress: (percent) => {
              void job.updateProgress(percent).catch(() => undefined);
            },
          },
          payload,
        );
      } catch (error) {
        if (error instanceof ExportCancelled) return { cancelled: true };
        if (error instanceof RetryLater) return later(error.delayMs);
        if (stopSignal.aborted) return later(STOP_DELAY_MS);
        throw error;
      }
    },
    {
      connection: redis,
      prefix: BULL_PREFIX,
      concurrency: 1,
      maxStalledCount: 3,
      settings: {
        backoffStrategy: (attemptsMade: number, type?: string) =>
          type === CONVERT_BACKOFF_TYPE
            ? convertBackoffDelayMs(attemptsMade, options.backoffBaseMs)
            : 60_000,
      },
    },
  );
  worker.on('error', (error) => {
    log.error({ err: error }, 'キューの処理でエラー');
  });
  worker.on('failed', (job, error) => {
    log.error({ err: error, jobId: job?.id }, '録画の書き出しのジョブが失敗した');
  });
  return worker;
}
