/**
 * ストーリーボードの作成ジョブを処理するロール。
 *
 * - キュー：`storyboard`（ペイロードは`@mirune/shared/queue`の`storyboardPayloadSchema`。workerが受け取ったらparseする）
 * - 積む側：coordinatorの`roles/coordinator/storyboard.ts`（変換済みのできたときと、DRのコピーができたとき）
 * - 再試行：失敗は1回だけ再試行する（BullMQ）。結果は実体の隣のファイルなので、registryへの登録はなく、同じ入力なら同じファイルを作り直す（冪等）
 * - 最後まで失敗したとき：failedに残す（24時間）。実体はストーリーボードなしのままで、管理コマンド`storyboards build`で作り直せる
 *
 * ffmpegだけで動き、GPUは使わない。字幕の取り出し（caption-extract.ts）と同じ扱い：視聴のための変換が動いている、
 * 急ぎの変換が待っている、更新のシグナルがある間は始めず、マシンごとに同時1本、ioniceのアイドルクラスとnice 19で読む。
 * workerが止まるとき（更新の入れ替えなど）は、ffmpegを止め、失敗にせず少しあとへ戻す。
 *
 * @see docs/design/storyboard.md §3
 * @module
 */
import { type Job, DelayedError, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { STORAGE_MARKER_LABELS, parseTranscodeCount } from '@mirune/shared/domain';
import {
  BULL_PREFIX,
  type MiruneQueues,
  type StoryboardPayload,
  queueNames,
  redisKeys,
  storyboardPayloadSchema,
} from '@mirune/shared/queue';
import type { StorageMarkerGuard } from '../../adapters/storage-marker';
import { type StoryboardJobDeps, runStoryboard } from '../../jobs/storyboard';
import { CM_DETECT_BLOCK_LABELS, cmDetectCommonBlock } from './cm-detect-gate';

/** 始めてはいけない理由があるときに、ジョブを待ちに戻す時間（ミリ秒） */
const BLOCKED_DELAY_MS = 60_000;
/** workerが止まるときに、ジョブを待ちに戻す時間（ミリ秒） */
const STOP_DELAY_MS = 10_000;

/** ストーリーボードのworkerの設定 */
export interface StoryboardWorkerOptions {
  /** BullMQとフラグの読み取りに使うRedis接続 */
  redis: Redis;
  /** 急ぎの変換が待っているかを数えるキュー */
  queues: Pick<MiruneQueues, 'convertUrgent' | 'convertRing'>;
  /** このマシンのworkerの名前（視聴のための変換の数のキーに使う） */
  workerName: string;
  /** ffmpegの実行ファイルのパス */
  ffmpeg: string;
  /** ffprobeの実行ファイルのパス */
  ffprobe: string;
  /** 実体の保存先のルート（MIRUNE_ARCHIVE_ROOT） */
  archiveRoot: string;
  /** 作業用のディレクトリ */
  workDir: string;
  /** ログの出力先 */
  log: Logger;
  /** workerを止めるときに中断するシグナル */
  stopSignal: AbortSignal;
  /** 保存先のマーカーの確かめ。録画用のディスクが外れているあいだは、読めないのを失敗にせず待つ。なければ確かめない */
  storageGuard?: StorageMarkerGuard;
  /** 作成の処理。テストで差し替える。既定は本物 */
  run?: (deps: StoryboardJobDeps, payload: StoryboardPayload) => ReturnType<typeof runStoryboard>;
}

/**
 * ストーリーボードの作成のworkerを始める。
 *
 * @param options - workerの設定
 * @returns 起動したBullMQのworker
 */
export function startStoryboardWorker(options: StoryboardWorkerOptions): Worker {
  const { redis, queues, log, workerName } = options;
  const run = options.run ?? runStoryboard;

  /**
   * 始めてはいけない理由を調べる（caption-extractと同じ）。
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

  const processor = async (job: Job<StoryboardPayload>, token?: string) => {
    const payload = storyboardPayloadSchema.parse(job.data);
    const jobLog = log.child({ jobId: job.id, mediaId: payload.mediaId });
    const later = async (reason: string, delayMs: number): Promise<never> => {
      jobLog.debug({ reason, delayMs }, 'ストーリーボードの作成をあとにする');
      await job.moveToDelayed(Date.now() + delayMs, token);
      throw new DelayedError();
    };

    if (options.storageGuard !== undefined && !(await options.storageGuard.check('archive'))) {
      return later(
        `録画用のディスクが見つからない（${STORAGE_MARKER_LABELS.archive}）`,
        BLOCKED_DELAY_MS,
      );
    }
    const reason = await blockReason();
    if (reason !== null) return later(reason, BLOCKED_DELAY_MS);

    try {
      return await run(
        {
          ffmpeg: options.ffmpeg,
          ffprobe: options.ffprobe,
          archiveRoot: options.archiveRoot,
          workDir: options.workDir,
          log: jobLog,
          signal: options.stopSignal,
        },
        payload,
      );
    } catch (error) {
      // 止めたときは失敗にせず待ちに戻す（試行の回数は使わない）
      if (options.stopSignal.aborted) return later('workerを止めた', STOP_DELAY_MS);
      throw error;
    }
  };

  const worker = new Worker<StoryboardPayload>(queueNames.storyboard, processor, {
    connection: redis,
    prefix: BULL_PREFIX,
    concurrency: 1,
    maxStalledCount: 3,
    // 長い番組は数分かかる。止まったとみなされないように
    lockDuration: 120_000,
  });
  worker.on('error', (error) => {
    log.error({ err: error, queue: worker.name }, 'キューの処理でエラー');
  });
  worker.on('failed', (job, error) => {
    log.warn(
      { err: error, queue: worker.name, jobId: job?.id },
      'ストーリーボードを作るジョブが失敗した',
    );
  });
  return worker;
}
