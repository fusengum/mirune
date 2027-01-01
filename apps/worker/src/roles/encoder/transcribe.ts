/**
 * 音声の文字起こしジョブを処理するロール。
 *
 * - キュー：`transcribe`（ペイロードは`@mirune/shared/queue`の`transcribePayloadSchema`。workerが受け取ったらparseする）
 * - 積む側：coordinator（`roles/coordinator/transcribe.ts`）。結果と進みはregistryキューへ依頼する（DBには触らない）
 * - 再試行：asrのHTTPの失敗は2回まで再試行する（BullMQ。1分 → 5分）。譲る・待つ戻しはmoveToDelayedで行い、試行の回数を使わない。
 *   GPUのメモリ不足が同じジョブで続いたら、{@link GPU_MEMORY_MAX_FAILURES}回で失敗にする
 * - 最後まで失敗したとき：failedを登録する
 *
 * 変換のキューが空のときのみ動き、区切り（5分）の前に毎回、止める理由を見て、あれば進みをジョブに書いてモデルを下ろし、
 * あとへ戻す（譲る）。戻ってきたら、ジョブに書いた進みから続ける（途中までの結果を使うので、再実行しても同じ結果になる）。
 * あわせて、asrの状況を数秒ごとにRedisの`mirune:worker:<名前>:asr`へ書く（coordinatorが積む先を決め、webが見せる）。
 *
 * @see docs/design/transcript-search.md §7.3
 * @see docs/design/transcript-search.md §7.12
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
  type AsrStatus,
  BULL_PREFIX,
  type MiruneQueues,
  type TranscribePayload,
  jobIds,
  queueNames,
  redisKeys,
  transcribePayloadSchema,
} from '@mirune/shared/queue';
import { type AsrClient, AsrError } from '../../adapters/asr/client';
import { transcribeFile } from '../../adapters/asr/transcribe';
import { PathRejected, resolveExistingFileInside } from '../../adapters/storage';
import type { StorageMarkerGuard } from '../../adapters/storage-marker';
import { gpuRoom, readGpuState } from './gpu-room';
import { TRANSCRIBE_BLOCK_LABELS, type TranscribeBlock, transcribeBlock } from './transcribe-gate';

/** 止める理由があった・asrが使えないときに、もう一度見にくるまでの間 */
const BLOCKED_DELAY_MS = 60_000;
/** workerが止まるときに、ジョブを待ちに戻す時間（ミリ秒） */
const STOP_DELAY_MS = 10_000;
/** GPUのメモリ不足のときに、ジョブを待ちに戻す時間（ミリ秒） */
const GPU_MEMORY_DELAY_MS = 5 * 60_000;
/** GPUのメモリ不足が同じジョブで続いたら、失敗にする回数 */
export const GPU_MEMORY_MAX_FAILURES = 3;
/** asrの状況をRedisへ書き直す間（ミリ秒） */
const STATUS_POLL_MS = 5_000;
/** asrの状況のキーの期限（秒） */
const STATUS_TTL_SECONDS = 60;
/** 作業領域に残ったPCMを消す古さ（ミリ秒。7日） */
const STALE_PCM_MS = 7 * 24 * 3_600_000;

/** ジョブのデータに書く進みのスキーマ。済んだ区切りが受け持った区間を持つので、続きから起こせる */
const progressSchema = z.object({
  /** 次に起こす区切りの番号（0始まり） */
  nextChunk: z.number().int().nonnegative(),
  /** 済んだところまでの、PCMの頭からのミリ秒 */
  doneMs: z.number().nonnegative(),
  /** asrが起こすのに使った時間の合計（ミリ秒） */
  asrMs: z.number().nonnegative(),
  /** GPUのメモリ不足で失敗した回数 */
  gpuFailures: z.number().int().nonnegative(),
  /** 済んだ区切りの文字起こし。開始・終了はミリ秒 */
  segments: z.array(z.object({ startMs: z.number(), endMs: z.number(), text: z.string() })),
});
/** 文字起こしの進み */
export type TranscribeProgress = z.infer<typeof progressSchema>;
/** ジョブのデータ：ペイロードに、進みを足したもの */
type TranscribeJobData = TranscribePayload & { progress?: TranscribeProgress };
const EMPTY_PROGRESS: TranscribeProgress = {
  nextChunk: 0,
  doneMs: 0,
  asrMs: 0,
  gpuFailures: 0,
  segments: [],
};

/**
 * ジョブのデータから進みを読む。
 *
 * @param data - ジョブのデータ
 * @returns 進み。書かれていない・壊れているときは、最初からの進み
 */
export function readTranscribeProgress(data: unknown): TranscribeProgress {
  const raw = (data as { progress?: unknown } | null)?.progress;
  const parsed = progressSchema.safeParse(raw);
  return parsed.success ? parsed.data : EMPTY_PROGRESS;
}

/** 区切りの前に止める理由が見つかった（譲る） */
class Yield extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** 文字起こしの設定 */
export interface TranscribeOptions {
  /** BullMQと状況の読み書きに使うRedis接続 */
  redis: Redis;
  /** 結果を登録するキューと、変換の待ちを数えるキュー */
  queues: Pick<MiruneQueues, 'registry' | 'convert' | 'convertUrgent' | 'convertRing'>;
  /** このマシンのworkerの名前（Redisのキーに使う） */
  workerName: string;
  /** MIRUNE_ASR_URLから作ったクライアント。なければ文字起こしを受けず、状況に`absent`を書く */
  asr: AsrClient | null;
  /** ffmpegとffprobe。どちらかがなければ、受けない */
  ffmpeg: string | null;
  /** ffprobeの実行ファイルのパス */
  ffprobe: string | null;
  /** 変換済みと予約で録ったDRの保存先（MIRUNE_ARCHIVE_ROOT） */
  archiveRoot: string;
  /** 作業領域（MIRUNE_WORK_DIR）。PCMは下のtranscribe/に置く */
  workDir: string;
  /** このマシンで動いている変換の数（変換の同時数の管理） */
  converting: () => number;
  /** ログの出力先 */
  log: Logger;
  /** workerを止めるときに中断するシグナル */
  stopSignal: AbortSignal;
  /** 保存先のマーカーの確かめ。なければ確かめない */
  storageGuard?: StorageMarkerGuard;
  /** 状況を書き直す間（ミリ秒）。テストで短くする */
  statusPollMs?: number;
  /** 起こす処理。テストで差し替える。既定は本物 */
  transcribe?: typeof transcribeFile;
}

/** 起動した文字起こし */
export interface RunningTranscribe {
  /** workerと状況の書き直しを止める */
  close: () => Promise<void>;
}

/**
 * 文字起こしのworkerと、asrの状況の書き直しを始める。
 *
 * @param options - 文字起こしの設定
 * @returns 止めるための`close`
 */
export function startTranscribe(options: TranscribeOptions): RunningTranscribe {
  const { redis, queues, workerName, asr, log } = options;
  const transcribe = options.transcribe ?? transcribeFile;
  const pcmDir = join(options.workDir, 'transcribe');
  const pcmPath = (p: Pick<TranscribePayload, 'recordingId' | 'attempt'>) =>
    join(pcmDir, `${p.recordingId}-${p.attempt}.pcm`);
  const runnable = asr !== null && options.ffmpeg !== null && options.ffprobe !== null;
  /** 今起こしている番組と進み（状況のキーの`current`） */
  let current: AsrStatus['current'] = null;

  /**
   * 止める理由を調べる。理由はTranscribeBlockの文字列。
   *
   * @returns 止める理由。なければnull
   */
  const blockReason = async (): Promise<TranscribeBlock | null> => {
    const [drain, transcodes, urgent, ring, normal, settings, gpu] = await Promise.all([
      redis.exists(redisKeys.convertDrain),
      redis.get(redisKeys.workerTranscodes(workerName)),
      queues.convertUrgent.getJobCountByTypes('waiting', 'prioritized'),
      queues.convertRing.getJobCountByTypes('waiting', 'prioritized'),
      queues.convert.getJobCountByTypes('waiting', 'prioritized'),
      redis.hgetall(redisKeys.workerSettings(workerName)),
      readGpuState(asr),
    ]);
    const parsed = parseWorkerSettings(settings);
    const converting = options.converting();
    const room = gpuRoom(gpu, (parsed?.concurrency ?? 1) - converting);
    return transcribeBlock({
      now: new Date(),
      draining: drain > 0,
      transcodes: parseTranscodeCount(transcodes),
      convertWaiting: urgent + ring + normal,
      urgentWaiting: urgent,
      converting,
      gpuRoom: room.asr,
      windowStart: parsed?.windowStart ?? null,
      windowEnd: parsed?.windowEnd ?? null,
    });
  };

  const registerProgress = async (payload: TranscribePayload, progressMs: number) => {
    if (progressMs <= 0) return;
    await queues.registry.add('transcript-progress', {
      kind: 'transcript-progress',
      recordingId: payload.recordingId,
      attempt: payload.attempt,
      progressMs: Math.round(progressMs),
    });
  };

  const register = async (
    payload: TranscribePayload,
    result: {
      outcome: 'done' | 'none' | 'failed';
      originPts: number | null;
      lines: readonly (readonly [number, string])[];
      error?: string;
      metrics?: Record<string, unknown>;
    },
  ) => {
    await queues.registry.add(
      'register-transcript',
      {
        kind: 'register-transcript',
        recordingId: payload.recordingId,
        attempt: payload.attempt,
        mediaId: payload.mediaId,
        outcome: result.outcome,
        originPts: result.originPts,
        captionsAttempt: payload.captions?.attempt ?? null,
        lines: result.lines.map(([startMs, text]) => [startMs, text] as [number, string]),
        ...(result.error === undefined ? {} : { error: result.error.slice(0, 2000) }),
        metrics: result.metrics ?? {},
      },
      { jobId: jobIds.registryTranscript(payload.recordingId, payload.attempt) },
    );
    await rm(pcmPath(payload), { force: true });
  };

  const processor = async (job: Job<TranscribeJobData>, token?: string) => {
    // runnableのときだけWorkerを作るので、ここではasrとツールがある
    if (asr === null || options.ffmpeg === null || options.ffprobe === null) {
      throw new Error('文字起こしの道具がない');
    }
    const { ffmpeg, ffprobe } = options;
    const payload = transcribePayloadSchema.parse(job.data);
    let progress = readTranscribeProgress(job.data);
    const jobLog = log.child({
      jobId: job.id,
      recordingId: payload.recordingId,
      attempt: payload.attempt,
    });
    const later = async (reason: string, delayMs: number): Promise<never> => {
      jobLog.debug({ reason, delayMs }, '文字起こしをあとにする');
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
    if (block !== null) return later(TRANSCRIBE_BLOCK_LABELS[block], BLOCKED_DELAY_MS);
    try {
      const health = await asr.health(options.stopSignal);
      if (health.state !== 'ready')
        return await later(`asrが使えない（${health.state}）`, BLOCKED_DELAY_MS);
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
      jobLog.warn({ code: error.code }, '文字起こしするファイルがない');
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

    try {
      current = { recordingId: payload.recordingId, doneMs: progress.doneMs, totalMs: 0 };
      const result = await transcribe({
        ffmpeg,
        ffprobe,
        asr,
        file,
        workDir: pcmDir,
        name: `${payload.recordingId}-${payload.attempt}`,
        captions: payload.captions,
        signal: options.stopSignal,
        // 譲るとき・止まるときのために、PCMは残す（終わったらregisterが消す）
        keepPcm: true,
        reusePcm: true,
        ...(progress.nextChunk > 0
          ? {
              resume: {
                nextChunk: progress.nextChunk,
                segments: progress.segments,
                asrMs: progress.asrMs,
              },
            }
          : {}),
        beforeChunk: async (_chunk, _count, audioMs) => {
          current = { recordingId: payload.recordingId, doneMs: progress.doneMs, totalMs: audioMs };
          const reason = await blockReason();
          if (reason === null) return;
          // 譲る：モデルをGPUから下ろす（変換とVRAMを取り合わない）。下ろせなくても譲る
          await asr.unload().catch((error: unknown) => {
            jobLog.warn({ err: error }, 'モデルを下ろせなかった');
          });
          throw new Yield(TRANSCRIBE_BLOCK_LABELS[reason]);
        },
        onChunk: async ({ chunk, picked, asrMs, audioMs }) => {
          progress = {
            ...progress,
            nextChunk: chunk.index + 1,
            doneMs: chunk.endMs,
            asrMs: progress.asrMs + asrMs,
            segments: [...progress.segments, ...picked],
          };
          current = { recordingId: payload.recordingId, doneMs: chunk.endMs, totalMs: audioMs };
          await save();
        },
      });
      current = null;
      await register(payload, {
        outcome: result.outcome,
        originPts: result.originPts,
        lines: result.lines,
        metrics: { ...result.metrics, durationMs: result.metrics.audioMs },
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
        // asrが応えない・準備中・ほかの要求を処理中：失敗にせず、あとで見にくる
        if (error.kind === 'unreachable' || error.kind === 'not_ready' || error.kind === 'busy') {
          return later(error.message, BLOCKED_DELAY_MS);
        }
        if (error.kind === 'gpu_memory') {
          progress = { ...progress, gpuFailures: progress.gpuFailures + 1 };
          if (progress.gpuFailures >= GPU_MEMORY_MAX_FAILURES) {
            jobLog.warn({ failures: progress.gpuFailures }, 'GPUのメモリ不足が続いた');
            return fail(error.message, { gpuFailures: progress.gpuFailures });
          }
          await save();
          return later(error.message, GPU_MEMORY_DELAY_MS);
        }
      }
      const final = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      jobLog.warn({ err: error, attempt: job.attemptsMade + 1, final }, '文字起こしができなかった');
      current = null;
      if (!final) throw error;
      return fail(error instanceof Error ? error.message : String(error), {
        attempts: job.attemptsMade + 1,
      });
    }
  };

  // --- 状況のキー ---
  const buildStatus = async (): Promise<AsrStatus> => {
    const base = { download: null, error: null, blocked: null, current: null, at: Date.now() };
    if (asr === null) return { ...base, configured: false, state: 'absent', device: null };
    let status: AsrStatus;
    try {
      const health = await asr.health();
      status = {
        ...base,
        configured: true,
        state: health.state,
        device: health.device,
        download: health.download,
        error: health.state === 'error' ? (health.error ?? 'unknown') : null,
      };
    } catch {
      return { ...base, configured: true, state: 'unreachable', device: null };
    }
    // 受けられないとき（ツールがない）は、readyにしない（coordinatorが積まない）
    if (!runnable) return { ...status, state: 'absent' };
    return { ...status, blocked: await blockReason().catch(() => null), current };
  };
  let publishing = false;
  const publish = async () => {
    if (publishing) return;
    publishing = true;
    try {
      await redis.set(
        redisKeys.workerAsr(workerName),
        JSON.stringify(await buildStatus()),
        'EX',
        STATUS_TTL_SECONDS,
      );
    } catch (error) {
      log.warn({ err: error }, '文字起こしの状況を書けなかった');
    } finally {
      publishing = false;
    }
  };
  // 設定の画面の「もう一度取得する」。取れた（消せた）encoderだけがasrに頼む
  const requestFetchRetry = async () => {
    if (asr === null || (await redis.del(redisKeys.asrFetchRetry)) === 0) return;
    await asr.fetchModel().catch((error: unknown) => {
      log.warn({ err: error }, 'asrにモデルの取得のやり直しを頼めなかった');
    });
  };
  void publish();
  const statusTimer = setInterval(() => {
    void publish();
    void requestFetchRetry().catch(() => undefined);
  }, options.statusPollMs ?? STATUS_POLL_MS);

  // --- 起動のとき：モデルを下ろし、古いPCMを消す ---
  if (runnable) {
    void asr.unload().catch(() => undefined);
    void sweepStalePcm(pcmDir, STALE_PCM_MS).catch((error: unknown) => {
      log.warn({ err: error }, '古いPCMを消せなかった');
    });
  }

  const worker = runnable
    ? new Worker<TranscribeJobData>(queueNames.transcribe, processor, {
        connection: redis,
        prefix: BULL_PREFIX,
        concurrency: 1,
        maxStalledCount: 3,
        // 区切り1つがCPUで数分かかる。止まったとみなされないように
        lockDuration: 120_000,
      })
    : null;
  worker?.on('error', (error) => {
    log.error({ err: error, queue: worker.name }, 'キューの処理でエラー');
  });
  worker?.on('failed', (job, error) => {
    log.warn({ err: error, queue: worker.name, jobId: job?.id }, '文字起こしのジョブが失敗した');
  });
  // キューが空になったら、モデルをGPUから下ろす（VRAMを持ったままにしない）
  worker?.on('drained', () => {
    void asr?.unload().catch(() => undefined);
  });

  return {
    close: async () => {
      clearInterval(statusTimer);
      await worker?.close();
      // 止めたあとは、受けられないものとしてキーを消す
      await redis.del(redisKeys.workerAsr(workerName)).catch(() => undefined);
    },
  };
}

/**
 * 作業領域のtranscribe/から、古いPCM（と途中のファイル）を消す。
 *
 * @param dir - PCMを置くディレクトリ。なければ何もしない
 * @param maxAgeMs - 消す古さ（ミリ秒）
 * @param now - 現在時刻（エポックミリ秒）。既定は`Date.now()`
 */
export async function sweepStalePcm(
  dir: string,
  maxAgeMs: number,
  now = Date.now(),
): Promise<void> {
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    if (!/\.pcm(\.part)?$/.test(name)) continue;
    const path = join(dir, name);
    const info = await stat(path).catch(() => null);
    if (info !== null && now - info.mtimeMs > maxAgeMs) await rm(path, { force: true });
  }
}
