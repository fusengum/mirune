/**
 * テロップの読み取りジョブを処理するロール。
 *
 * - キュー：`telop-ocr`（ペイロードは`@mirune/shared/queue`の`telopOcrPayloadSchema`。workerが受け取ったらparseする）
 * - 積む側：coordinator（`roles/coordinator/telop.ts`）。結果と進みはregistryキューへ依頼する（DBには触らない）
 * - 再試行：asrのHTTPの失敗は2回まで再試行する（BullMQ。1分 → 5分）。譲る・待つ戻しはmoveToDelayedで行い、試行の回数を使わない。
 *   GPUのメモリ不足が同じジョブで続いたら、{@link TELOP_GPU_MEMORY_MAX_FAILURES}回で失敗にする
 * - 最後まで失敗したとき：failedを登録する
 *
 * 文字起こしのキューが空で、変換・視聴がないときのみ動く。区切り（番組の60秒＝20コマ）の頭で毎回、止める理由を見て、
 * あればOCRを下ろして60秒あとへ戻す（譲る）。戻ってきたら、ジョブに書いた進み（次のコマの番号）から続ける。
 * 途中の結果は作業領域のファイルに置くので、再実行しても続きから同じ結果になる（冪等）。
 * あわせて、asrのOCRの状況を数秒ごとにRedisの`mirune:worker:<名前>:telop`へ書く（coordinatorが積む先を決める）。
 *
 * @see docs/design/transcript-search.md §8.3
 * @module
 */
import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { type Job, DelayedError, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { z } from 'zod';
import {
  STORAGE_MARKER_LABELS,
  parseTranscodeCount,
  parseWorkerSettings,
} from '@mirune/shared/domain';
import {
  BULL_PREFIX,
  type MiruneQueues,
  type TelopOcrPayload,
  type TelopWorkerStatus,
  jobIds,
  queueNames,
  redisKeys,
  telopOcrPayloadSchema,
} from '@mirune/shared/queue';
import { type AsrClient, AsrError } from '../../adapters/asr/client';
import { readTelops } from '../../adapters/asr/telop';
import { PathRejected, resolveExistingFileInside } from '../../adapters/storage';
import type { StorageMarkerGuard } from '../../adapters/storage-marker';
import { gpuRoom, readGpuState } from './gpu-room';
import { TELOP_BLOCK_LABELS, type TelopBlock, telopBlock } from './telop-gate';

/** 止める理由があったときに、もう一度見にくるまでの間（ミリ秒） */
const BLOCKED_DELAY_MS = 60_000;
/** workerが止まるときに、ジョブを待ちに戻す時間（ミリ秒） */
const STOP_DELAY_MS = 10_000;
/** GPUのメモリ不足のときに、ジョブを待ちに戻す時間（ミリ秒） */
const GPU_MEMORY_DELAY_MS = 5 * 60_000;
/** GPUのメモリ不足が同じジョブで続いたら、失敗にする回数 */
export const TELOP_GPU_MEMORY_MAX_FAILURES = 3;
/** asrのOCRの状況をRedisへ書き直す間（ミリ秒） */
const STATUS_POLL_MS = 5_000;
/** 状況のキーの期限（秒） */
const STATUS_TTL_SECONDS = 60;
/** 作業領域に残った途中のファイルを消す古さ（ミリ秒。7日） */
const STALE_WORK_MS = 7 * 24 * 3_600_000;

/** ジョブのデータに書く進みのスキーマ。nextFrameは区切りの頭（20の倍数）か、読み終えたときの次のコマ */
const progressSchema = z.object({
  /** 次に読むコマの番号（0始まり） */
  nextFrame: z.number().int().nonnegative(),
  /** 済んだところまでの、番組の頭からのミリ秒 */
  doneMs: z.number().nonnegative(),
  /** GPUのメモリ不足で失敗した回数 */
  gpuFailures: z.number().int().nonnegative(),
});
/** テロップの読み取りの進み */
export type TelopProgress = z.infer<typeof progressSchema>;
/** ジョブのデータ：ペイロードに、進みを足したもの */
type TelopJobData = TelopOcrPayload & { progress?: TelopProgress };
const EMPTY_PROGRESS: TelopProgress = { nextFrame: 0, doneMs: 0, gpuFailures: 0 };

/**
 * ジョブのデータから進みを読む。
 *
 * @param data - ジョブのデータ
 * @returns 進み。書かれていない・壊れているときは、最初からの進み
 */
export function readTelopProgress(data: unknown): TelopProgress {
  const parsed = progressSchema.safeParse((data as { progress?: unknown } | null)?.progress);
  return parsed.success ? parsed.data : EMPTY_PROGRESS;
}

/** 区切りの前に止める理由が見つかった（譲る） */
class Yield extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** テロップの読み取りの設定 */
export interface TelopOcrOptions {
  /** BullMQと状況の読み書きに使うRedis接続 */
  redis: Redis;
  /** 結果を登録するキューと、変換・文字起こしの待ちを数えるキュー */
  queues: Pick<
    MiruneQueues,
    'registry' | 'convert' | 'convertUrgent' | 'convertRing' | 'transcribe'
  >;
  /** このマシンのworkerの名前（Redisのキーに使う） */
  workerName: string;
  /** MIRUNE_ASR_URLから作ったクライアント。なければ受けず、状況に`absent`を書く */
  asr: AsrClient | null;
  /** ffmpegの実行ファイルのパス。なければ受けない */
  ffmpeg: string | null;
  /** ffprobeの実行ファイルのパス。なければ受けない */
  ffprobe: string | null;
  /** 変換済みと予約で録ったDRの保存先（MIRUNE_ARCHIVE_ROOT） */
  archiveRoot: string;
  /** 作業領域（MIRUNE_WORK_DIR）。途中の結果は下のtelop/に置く */
  workDir: string;
  /** このマシンで動いている変換の数 */
  converting: () => number;
  /** ログの出力先 */
  log: Logger;
  /** workerを止めるときに中断するシグナル */
  stopSignal: AbortSignal;
  /** 保存先のマーカーの確かめ。なければ確かめない */
  storageGuard?: StorageMarkerGuard;
  /** 状況を書き直す間（ミリ秒）。テストで短くする */
  statusPollMs?: number;
  /** 1区切りのコマの数。テストで縮める */
  chunkFrames?: number;
}

/** 起動したテロップの読み取り */
export interface RunningTelopOcr {
  /** workerと状況の書き直しを止める */
  close: () => Promise<void>;
}

/**
 * テロップの読み取りのworkerと、asrのOCRの状況の書き直しを始める。
 *
 * @param options - テロップの読み取りの設定
 * @returns 止めるための`close`
 */
export function startTelopOcr(options: TelopOcrOptions): RunningTelopOcr {
  const { redis, queues, workerName, asr, log } = options;
  const workDir = join(options.workDir, 'telop');
  const workFile = (p: Pick<TelopOcrPayload, 'recordingId' | 'attempt'>) =>
    join(workDir, `${p.recordingId}-${p.attempt}.jsonl`);
  const runnable = asr !== null && options.ffmpeg !== null && options.ffprobe !== null;
  let current: TelopWorkerStatus['current'] = null;

  const blockReason = async (): Promise<TelopBlock | null> => {
    const [drain, transcodes, urgent, ring, normal, settings, transcribing, gpu] =
      await Promise.all([
        redis.exists(redisKeys.convertDrain),
        redis.get(redisKeys.workerTranscodes(workerName)),
        queues.convertUrgent.getJobCountByTypes('waiting', 'prioritized'),
        queues.convertRing.getJobCountByTypes('waiting', 'prioritized'),
        queues.convert.getJobCountByTypes('waiting', 'prioritized'),
        redis.hgetall(redisKeys.workerSettings(workerName)),
        queues.transcribe.getJobCountByTypes('waiting', 'prioritized', 'active', 'delayed'),
        readGpuState(asr),
      ]);
    const parsed = parseWorkerSettings(settings);
    const converting = options.converting();
    const room = gpuRoom(gpu, (parsed?.concurrency ?? 1) - converting);
    return telopBlock({
      now: new Date(),
      draining: drain > 0,
      transcodes: parseTranscodeCount(transcodes),
      convertWaiting: urgent + ring + normal,
      urgentWaiting: urgent,
      converting,
      gpuRoom: room.ocr,
      windowStart: parsed?.windowStart ?? null,
      windowEnd: parsed?.windowEnd ?? null,
      transcribing,
      bothRoom: room.both,
    });
  };

  const registerProgress = async (payload: TelopOcrPayload, progressMs: number) => {
    if (progressMs <= 0) return;
    await queues.registry.add('telop-progress', {
      kind: 'telop-progress',
      recordingId: payload.recordingId,
      attempt: payload.attempt,
      progressMs: Math.round(progressMs),
    });
  };

  const register = async (
    payload: TelopOcrPayload,
    result: {
      outcome: 'done' | 'none' | 'failed';
      originPts: number | null;
      lines: readonly (readonly [number, string])[];
      error?: string;
      metrics?: Record<string, unknown>;
    },
  ) => {
    await queues.registry.add(
      'register-telop',
      {
        kind: 'register-telop',
        recordingId: payload.recordingId,
        attempt: payload.attempt,
        mediaId: payload.mediaId,
        outcome: result.outcome,
        originPts: result.originPts,
        lines: result.lines.map(([startMs, text]) => [startMs, text] as [number, string]),
        ...(result.error === undefined ? {} : { error: result.error.slice(0, 2000) }),
        metrics: result.metrics ?? {},
      },
      { jobId: jobIds.registryTelop(payload.recordingId, payload.attempt) },
    );
    await rm(workFile(payload), { force: true });
  };

  const processor = async (job: Job<TelopJobData>, token?: string) => {
    if (asr === null || options.ffmpeg === null || options.ffprobe === null) {
      throw new Error('テロップの読み取りの道具がない');
    }
    const { ffmpeg, ffprobe } = options;
    const payload = telopOcrPayloadSchema.parse(job.data);
    let progress = readTelopProgress(job.data);
    const jobLog = log.child({
      jobId: job.id,
      recordingId: payload.recordingId,
      attempt: payload.attempt,
    });
    const later = async (reason: string, delayMs: number): Promise<never> => {
      jobLog.debug({ reason, delayMs }, 'テロップの読み取りをあとにする');
      current = null;
      await job.moveToDelayed(Date.now() + delayMs, token);
      throw new DelayedError();
    };
    const save = () => job.updateData({ ...payload, progress });

    // 1 始めてよいか（駄目なら試行の回数を使わずに戻す）
    if (options.storageGuard !== undefined && !(await options.storageGuard.check('archive'))) {
      return later(
        `録画用のディスクが見つからない（${STORAGE_MARKER_LABELS.archive}）`,
        BLOCKED_DELAY_MS,
      );
    }
    const block = await blockReason();
    if (block !== null) return later(TELOP_BLOCK_LABELS[block], BLOCKED_DELAY_MS);
    try {
      const health = await asr.health(options.stopSignal);
      const ocrState = health.ocr?.state ?? 'absent';
      if (ocrState !== 'ready')
        return await later(`OCRが使えない（${ocrState}）`, BLOCKED_DELAY_MS);
    } catch (error) {
      if (error instanceof DelayedError) throw error;
      if (options.stopSignal.aborted) return later('workerを止めた', STOP_DELAY_MS);
      if (error instanceof AsrError) return later(error.message, BLOCKED_DELAY_MS);
      throw error;
    }

    let file: string;
    try {
      file = await resolveExistingFileInside(options.archiveRoot, payload.file.path);
    } catch (error) {
      if (!(error instanceof PathRejected)) throw error;
      jobLog.warn({ code: error.code }, 'テロップを読むファイルがない');
      await register(payload, {
        outcome: 'failed',
        originPts: null,
        lines: [],
        error: 'ファイルがない',
      });
      return { outcome: 'failed' } as const;
    }

    const fail = async (message: string, metrics: Record<string, unknown> = {}) => {
      current = null;
      await register(payload, {
        outcome: 'failed',
        originPts: null,
        lines: [],
        error: message,
        metrics,
      });
      return { outcome: 'failed' } as const;
    };

    let totalMs = 0;
    try {
      current = { recordingId: payload.recordingId, doneMs: progress.doneMs, totalMs: 0 };
      const result = await readTelops({
        ffmpeg,
        ffprobe,
        asr,
        file,
        workFile: workFile(payload),
        cm: payload.cm,
        signal: options.stopSignal,
        ...(options.chunkFrames === undefined ? {} : { chunkFrames: options.chunkFrames }),
        ...(progress.nextFrame > 0 ? { resume: { nextFrame: progress.nextFrame } } : {}),
        beforeChunk: async (info) => {
          totalMs = info.totalMs;
          current = { recordingId: payload.recordingId, doneMs: progress.doneMs, totalMs };
          const reason = await blockReason();
          if (reason === null) return;
          // 譲る：OCRをGPUから下ろす（変換とVRAMを取り合わない）。下ろせなくても譲る
          await asr.unload(undefined, 'ocr').catch((error: unknown) => {
            jobLog.warn({ err: error }, 'OCRを下ろせなかった');
          });
          throw new Yield(TELOP_BLOCK_LABELS[reason]);
        },
        onChunk: async (info) => {
          progress = { ...progress, nextFrame: info.nextFrame, doneMs: info.doneMs };
          current = {
            recordingId: payload.recordingId,
            doneMs: info.doneMs,
            totalMs: info.totalMs,
          };
          await save();
        },
      });
      current = null;
      await register(payload, {
        outcome: result.outcome,
        originPts: result.originPts,
        lines: result.lines,
        metrics: { ...result.metrics, durationMs: totalMs },
      });
      return { outcome: result.outcome, lines: result.lines.length } as const;
    } catch (error) {
      if (error instanceof Yield) {
        await registerProgress(payload, progress.doneMs).catch(() => undefined);
        return later(error.reason, BLOCKED_DELAY_MS);
      }
      if (options.stopSignal.aborted) {
        await registerProgress(payload, progress.doneMs).catch(() => undefined);
        return later('workerを止めた', STOP_DELAY_MS);
      }
      if (error instanceof AsrError) {
        // asrが応えない・準備中・文字起こしのモデルが載っている（409）：失敗にせず、あとで見にくる
        if (error.kind === 'unreachable' || error.kind === 'not_ready' || error.kind === 'busy') {
          await registerProgress(payload, progress.doneMs).catch(() => undefined);
          return later(error.message, BLOCKED_DELAY_MS);
        }
        if (error.kind === 'gpu_memory') {
          progress = { ...progress, gpuFailures: progress.gpuFailures + 1 };
          if (progress.gpuFailures >= TELOP_GPU_MEMORY_MAX_FAILURES) {
            jobLog.warn({ failures: progress.gpuFailures }, 'GPUのメモリ不足が続いた');
            return fail(error.message, { gpuFailures: progress.gpuFailures });
          }
          await save();
          return later(error.message, GPU_MEMORY_DELAY_MS);
        }
      }
      const final = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      jobLog.warn({ err: error, attempt: job.attemptsMade + 1, final }, 'テロップを読めなかった');
      current = null;
      if (!final) throw error;
      return fail(error instanceof Error ? error.message : String(error), {
        attempts: job.attemptsMade + 1,
      });
    }
  };

  // --- 状況のキー ---
  const buildStatus = async (): Promise<TelopWorkerStatus> => {
    const base = { provider: null, error: null, blocked: null, current: null, at: Date.now() };
    if (asr === null) return { ...base, state: 'absent' };
    let health;
    try {
      health = await asr.health();
    } catch {
      return { ...base, state: 'unreachable' };
    }
    // 古いasr（ocrの欄がない）と、受けられないとき（ツールがない）は、readyにしない（coordinatorが積まない）
    if (!runnable || health.ocr === undefined) return { ...base, state: 'absent' };
    return {
      ...base,
      state: health.ocr.state,
      provider: health.ocr.provider,
      error: health.ocr.error ?? null,
      blocked: await blockReason().catch(() => null),
      current,
    };
  };
  let publishing = false;
  const publish = async () => {
    if (publishing) return;
    publishing = true;
    try {
      await redis.set(
        redisKeys.workerTelop(workerName),
        JSON.stringify(await buildStatus()),
        'EX',
        STATUS_TTL_SECONDS,
      );
    } catch (error) {
      log.warn({ err: error }, 'テロップの読み取りの状況を書けなかった');
    } finally {
      publishing = false;
    }
  };
  void publish();
  const statusTimer = setInterval(() => {
    void publish();
  }, options.statusPollMs ?? STATUS_POLL_MS);

  // --- 起動のとき：OCRを下ろし、古い途中のファイルを消す ---
  if (runnable) {
    void asr.unload(undefined, 'ocr').catch(() => undefined);
    void sweepStaleTelopWork(workDir, STALE_WORK_MS).catch((error: unknown) => {
      log.warn({ err: error }, '古い途中のファイルを消せなかった');
    });
  }

  const worker = runnable
    ? new Worker<TelopJobData>(queueNames.telopOcr, processor, {
        connection: redis,
        prefix: BULL_PREFIX,
        concurrency: 1,
        maxStalledCount: 3,
        lockDuration: 120_000,
      })
    : null;
  worker?.on('error', (error) => {
    log.error({ err: error, queue: worker.name }, 'キューの処理でエラー');
  });
  worker?.on('failed', (job, error) => {
    log.warn({ err: error, queue: worker.name, jobId: job?.id }, 'テロップのジョブが失敗した');
  });
  // キューが空になったら、OCRをGPUから下ろす（VRAMを持ったままにしない）
  worker?.on('drained', () => {
    void asr?.unload(undefined, 'ocr').catch(() => undefined);
  });

  return {
    close: async () => {
      clearInterval(statusTimer);
      await worker?.close();
      await redis.del(redisKeys.workerTelop(workerName)).catch(() => undefined);
    },
  };
}

/**
 * 作業領域のtelop/から、古い途中のファイルを消す。
 *
 * @param dir - 途中の結果を置くディレクトリ。なければ何もしない
 * @param maxAgeMs - 消す古さ（ミリ秒）
 * @param now - 現在時刻（エポックミリ秒）。既定は`Date.now()`
 */
export async function sweepStaleTelopWork(
  dir: string,
  maxAgeMs: number,
  now = Date.now(),
): Promise<void> {
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    const path = join(dir, name);
    const info = await stat(path).catch(() => null);
    if (info !== null && now - info.mtimeMs > maxAgeMs) await rm(path, { force: true });
  }
}
