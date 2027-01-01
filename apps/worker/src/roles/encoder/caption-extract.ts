/**
 * 字幕の取り出しジョブを処理するロール。
 *
 * - キュー：`caption-extract`（ペイロードは`@mirune/shared/queue`の`captionExtractPayloadSchema`。workerが受け取ったらparseする）
 * - 積む側：coordinator（録画の登録のあとと、別の実体が使えるようになったとき）。結果はregistryキューの`register-captions`で返す
 * - 再試行：失敗は2回まで再試行する（BullMQ）。同じ入力なら同じ結果を返すので、再実行しても安全（冪等）
 * - 最後まで失敗したとき：最後の試行も失敗したら、failedを登録する（通知はしない）。ファイルがなければ、再試行せずにfailedを登録する
 *   （別の実体が使えるようになったら、coordinatorが積み直す）
 *
 * ffmpegだけで動き、CMのツールもGPUも要らない。視聴のための変換が動いている、急ぎの変換が待っている、更新のシグナルがある間は、
 * 新しく始めない（cm-detectと同じ理由。「変換を行う時間帯」は見ない。CPUが軽いため）。マシンごとに同時1本、ioniceのアイドルクラスで読む。
 * workerが止まるとき（更新の入れ替えなど）は、ffmpegを止め、失敗にせずに少しあとへ戻す（試行の回数は使わない）。
 *
 * @see docs/design/caption-search.md §2.3
 * @module
 */
import { type Job, DelayedError, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { STORAGE_MARKER_LABELS, parseTranscodeCount } from '@mirune/shared/domain';
import {
  BULL_PREFIX,
  type CaptionExtractPayload,
  type MiruneQueues,
  captionExtractPayloadSchema,
  jobIds,
  queueNames,
  redisKeys,
} from '@mirune/shared/queue';
import { extractCaptions } from '../../adapters/captions/extract';
import { PathRejected, resolveExistingFileInside } from '../../adapters/storage';
import type { StorageMarkerGuard } from '../../adapters/storage-marker';
import { CM_DETECT_BLOCK_LABELS, cmDetectCommonBlock } from './cm-detect-gate';

/** 止める理由があったときに、そのジョブをもう一度見にくるまでの間（ミリ秒） */
const BLOCKED_DELAY_MS = 60_000;
/** workerが止まるときに、ジョブを待ちに戻す時間（ミリ秒） */
const STOP_DELAY_MS = 10_000;

/** 字幕の取り出しのworkerの設定 */
export interface CaptionExtractWorkerOptions {
  /** BullMQとフラグの読み取りに使うRedis接続 */
  redis: Redis;
  /** 結果を登録するキューと、急ぎの変換が待っているかを数えるキュー */
  queues: Pick<MiruneQueues, 'registry' | 'convertUrgent' | 'convertRing'>;
  /** このマシンのworkerの名前（視聴のための変換の数のキーに使う） */
  workerName: string;
  /** ffmpegの実行ファイルのパス */
  ffmpeg: string;
  /** 変換済みと予約で録ったDRの保存先（MIRUNE_ARCHIVE_ROOT） */
  archiveRoot: string;
  /** ログの出力先 */
  log: Logger;
  /** workerを止めるときに中断するシグナル */
  stopSignal: AbortSignal;
  /** 保存先のマーカーの確かめ。録画用のディスクが外れているあいだは、読めないのを失敗にせず待つ。なければ確かめない */
  storageGuard?: StorageMarkerGuard;
  /** 取り出しの処理。テストで差し替える。既定は本物 */
  extract?: typeof extractCaptions;
}

/** 字幕の結果を登録する依頼を積むキュー（registry） */
export type CaptionRegisterQueue = Pick<MiruneQueues['registry'], 'add'>;

/**
 * 結果をcoordinatorへ登録する依頼として積む。
 *
 * @param registry - registryキュー
 * @param payload - 取り出しのジョブのペイロード（録画・試行・実体を指す）
 * @param result - 取り出しの結果。`outcome`は完了・字幕なし・失敗、`originPts`は録画の頭の映像PTS（90kHz。読めなければnull）、`lines`は`[開始ミリ秒, 文字]`の並び、`error`は失敗の理由、`metrics`は計測値
 */
export async function registerCaptionResult(
  registry: CaptionRegisterQueue,
  payload: Pick<CaptionExtractPayload, 'recordingId' | 'attempt' | 'mediaId'>,
  result: {
    outcome: 'done' | 'none' | 'failed';
    originPts: number | null;
    lines: readonly (readonly [number, string])[];
    error?: string;
    metrics?: Record<string, unknown>;
  },
): Promise<void> {
  await registry.add(
    'register-captions',
    {
      kind: 'register-captions',
      recordingId: payload.recordingId,
      attempt: payload.attempt,
      mediaId: payload.mediaId,
      outcome: result.outcome,
      originPts: result.originPts,
      lines: result.lines.map(([startMs, text]) => [startMs, text] as [number, string]),
      ...(result.error === undefined ? {} : { error: result.error.slice(0, 2000) }),
      metrics: result.metrics ?? {},
    },
    { jobId: jobIds.registryCaptions(payload.recordingId, payload.attempt) },
  );
}

/**
 * 字幕の取り出しのworkerを始める。
 *
 * @param options - workerの設定
 * @returns 起動したBullMQのworker
 */
export function startCaptionExtractWorker(options: CaptionExtractWorkerOptions): Worker {
  const { redis, queues, log, workerName } = options;
  const extract = options.extract ?? extractCaptions;

  /**
   * 始めてはいけない理由を調べる（cm-detectと同じ、時間帯を除く）。
   *
   * @returns 始めてはいけない理由。なければnull
   */
  const blockReason = async (): Promise<string | null> => {
    const [drain, transcodes, urgent, ring] = await Promise.all([
      redis.exists(redisKeys.convertDrain),
      redis.get(redisKeys.workerTranscodes(workerName)),
      queues.convertUrgent.getJobCountByTypes('waiting', 'prioritized'),
      queues.convertRing.getJobCountByTypes('waiting', 'prioritized'),
    ]);
    const block = cmDetectCommonBlock({
      now: new Date(),
      draining: drain > 0,
      transcodes: parseTranscodeCount(transcodes),
      urgentWaiting: urgent + ring,
      convertWaiting: 0,
      cmLogoBusy: false,
      windowStart: null,
      windowEnd: null,
    });
    return block === null ? null : CM_DETECT_BLOCK_LABELS[block];
  };

  const processor = async (job: Job<CaptionExtractPayload>, token?: string) => {
    const payload = captionExtractPayloadSchema.parse(job.data);
    const jobLog = log.child({
      jobId: job.id,
      recordingId: payload.recordingId,
      attempt: payload.attempt,
    });
    const later = async (reason: string, delayMs: number): Promise<never> => {
      jobLog.debug({ reason, delayMs }, '字幕の取り出しをあとにする');
      await job.moveToDelayed(Date.now() + delayMs, token);
      throw new DelayedError();
    };

    // 録画用のディスクが外れているあいだは、ファイルが見えず失敗になるので、始めない
    if (options.storageGuard !== undefined && !(await options.storageGuard.check('archive'))) {
      return later(
        `録画用のディスクが見つからない（${STORAGE_MARKER_LABELS.archive}）`,
        BLOCKED_DELAY_MS,
      );
    }
    const reason = await blockReason();
    if (reason !== null) return later(reason, BLOCKED_DELAY_MS);

    let file: string;
    try {
      file = await resolveExistingFileInside(options.archiveRoot, payload.file.path);
    } catch (error) {
      if (!(error instanceof PathRejected)) throw error;
      jobLog.warn({ code: error.code }, '字幕を取り出すファイルがない');
      await registerCaptionResult(queues.registry, payload, {
        outcome: 'failed',
        originPts: null,
        lines: [],
        error: 'ファイルがない',
      });
      return { outcome: 'failed' } as const;
    }

    try {
      const result = await extract({ ffmpeg: options.ffmpeg, file, signal: options.stopSignal });
      await registerCaptionResult(queues.registry, payload, {
        outcome: result.outcome,
        originPts: result.originPts,
        lines: result.lines.map((line) => [line.startMs, line.text] as const),
        metrics: { ...result.metrics },
      });
      return { outcome: result.outcome, lines: result.lines.length } as const;
    } catch (error) {
      if (options.stopSignal.aborted) {
        // 失敗にせず待ちに戻す（試行の回数は使わない）
        return later('workerを止めた', STOP_DELAY_MS);
      }
      const final = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      jobLog.warn({ err: error, attempt: job.attemptsMade + 1, final }, '字幕を取り出せなかった');
      if (!final) throw error;
      const message = error instanceof Error ? error.message : String(error);
      await registerCaptionResult(queues.registry, payload, {
        outcome: 'failed',
        originPts: null,
        lines: [],
        error: message,
        metrics: { attempts: job.attemptsMade + 1 },
      });
      return { outcome: 'failed' } as const;
    }
  };

  const worker = new Worker<CaptionExtractPayload>(queueNames.captionExtract, processor, {
    connection: redis,
    prefix: BULL_PREFIX,
    concurrency: 1,
    maxStalledCount: 3,
    // ファイルを頭から終わりまで読むので、1本で数分かかる。止まったとみなされないように
    lockDuration: 120_000,
  });
  worker.on('error', (error) => {
    log.error({ err: error, queue: worker.name }, 'キューの処理でエラー');
  });
  worker.on('failed', (job, error) => {
    log.warn({ err: error, queue: worker.name, jobId: job?.id }, '字幕を取り出すジョブが失敗した');
  });
  return worker;
}
