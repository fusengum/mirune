/**
 * ロゴ作りのジョブを処理するロール。CMのツールが揃ったencoderだけが取る。
 *
 * - キュー：`cm-logo`（解析・確かめ）と`cm-logo-frame`（場面の1枚）。ペイロードは`@mirune/shared/queue`の`cmLogoPayloadSchema`・
 *   `cmLogoFramePayloadSchema`で、workerが受け取ったらparseする
 * - 積む側：coordinator（画面の操作を受けて積む）。結果はregistryキューで返す
 * - 再試行：しない（`attempts: 1`）。利用者が画面で待つジョブなので、失敗はすぐ画面に返す。workerの再起動で中断したときだけ、
 *   失敗にせずに少しあとへ戻す
 * - 最後まで失敗したとき：`register-cm-failed`で登録し、coordinatorが状態をfailedにする
 *
 * cm-logoキュー（解析・確かめ）：このMirune全体で1本ずつ（`mirune:cm-logo:lock`）。利用者が画面で待つジョブなので、
 * 変換を行う時間帯には関係なく動かすが、急ぎの変換（convert-urgent）の待ちと、更新のための止めるシグナルには従う。
 * 画面の「中止」はRedisのシグナル（`mirune:cm-logo:cancel:<logoId>`）で、2秒おきに見て止める。
 * workerが止まるとき（更新の入れ替えなど）は、ツールを止め（SIGTERM、聞かなければCM_KILL_GRACE_MSでSIGKILL）、
 * 失敗にせずに少しあとへ戻す（moveToDelayed。試行の回数は使わない）。新しいworkerが最初からやり直す。更新のコマンドは
 * CMの解析の終わりを待たない。中断したジョブは、待ちの状態に前の進み具合が残るので、
 * 画面はそれを「中断した」と読む（cm-skip-flow.tsのprogressView）。始めるときに進み具合を空にする。
 *
 * cm-logo-frameキュー（場面の1枚）：録画の数MBを読んでffmpegを1回動かすだけ（数秒）なので、ロックを取らず、
 * 解析・確かめ・番組ごとの検出の後ろに並ばずに、それらと並んで動かす。急ぎの変換や止めるシグナルも待たない
 * （待たせると、画面の「場面を用意しています」が長くなる）。
 *
 * @see docs/design/cm-detection.md §4.7
 * @see docs/design/cm-detection.md §10
 * @module
 */
import { type Job, DelayedError, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { STORAGE_MARKER_LABELS } from '@mirune/shared/domain';
import {
  BULL_PREFIX,
  type CmLogoFramePayload,
  type CmLogoPayload,
  type MiruneQueues,
  cmLogoFramePayloadSchema,
  cmLogoPayloadSchema,
  jobIds,
  queueNames,
  redisKeys,
} from '@mirune/shared/queue';
import { findLowPriorityTools } from '../../adapters/cm/priority';
import type { StorageMarkerGuard } from '../../adapters/storage-marker';
import type { CmToolchain } from '../../adapters/toolchain';
import { type CmJobConfig, type CmJobDeps, CmJobFailed } from '../../jobs/cm/common';
import { runLogoCheck } from '../../jobs/cm/logo-check';
import { runLogoFrames } from '../../jobs/cm/logo-frames';
import { runLogoScan } from '../../jobs/cm/logo-scan';
import { tryAcquireLock } from '../coordinator/lock';

/** 画面の「中止」のシグナルを見る間隔（ミリ秒） */
const CANCEL_POLL_MS = 2_000;
/** このMirune全体のロックの期限（ミリ秒） */
const LOCK_TTL_MS = 60_000;
/** ロックを置き直す間隔（ミリ秒） */
const LOCK_RENEW_MS = 20_000;
/** ロックが取れない、急ぎの変換が待っている、更新のシグナルがあるときに、もう一度見にくるまでの間（ミリ秒） */
const BUSY_DELAY_MS = 15_000;
/** workerが止まるときに、ジョブを待ちに戻す時間（ミリ秒） */
const STOP_DELAY_MS = 10_000;

/** ロゴ作りのworkerの設定 */
export interface CmLogoWorkerOptions {
  /** BullMQとロック・シグナルに使うRedis接続 */
  redis: Redis;
  /** 結果を登録するキューと、急ぎの変換が待っているかを数えるキュー */
  queues: Pick<MiruneQueues, 'registry' | 'convertUrgent' | 'convertRing'>;
  /** このマシンのworkerの名前（ロックの持ち主として使う） */
  workerName: string;
  /** ffmpegの実行ファイルのパス */
  ffmpeg: string;
  /** ffprobeの実行ファイルのパス */
  ffprobe: string;
  /** CMのツール */
  cm: CmToolchain;
  /** CMのジョブの設定 */
  config: CmJobConfig;
  /** ログの出力先 */
  log: Logger;
  /** workerを止めるときに中断するシグナル */
  stopSignal: AbortSignal;
  /** 「中止」のシグナルを見る間隔（ミリ秒）。既定は2秒 */
  cancelPollMs?: number;
  /** 保存先のマーカーの確かめ。変換済み・全録の録画先のディスクが外れているあいだは、始めずにあとにする。なければ確かめない */
  storageGuard?: StorageMarkerGuard;
}

/**
 * マーカーがない保存先があれば、その呼び名を返す。
 *
 * @param guard - 保存先のマーカーの確かめ。なければ確かめない
 * @returns マーカーがない保存先の呼び名。なければnull
 */
async function missingStorage(guard: StorageMarkerGuard | undefined): Promise<string | null> {
  if (guard === undefined) return null;
  for (const kind of ['archive', 'ring'] as const) {
    if (!(await guard.check(kind))) return STORAGE_MARKER_LABELS[kind];
  }
  return null;
}

/**
 * 失敗を登録する。失敗は画面に返す（coordinatorが状態をfailedにする）。再試行はしない。
 *
 * @param queues - registryキュー
 * @param jobLog - ジョブのログ
 * @param payload - 失敗したジョブのペイロード
 * @param error - 失敗の原因
 * @returns 失敗の理由
 */
async function registerFailure(
  queues: Pick<MiruneQueues, 'registry'>,
  jobLog: Logger,
  payload: CmLogoPayload,
  error: unknown,
): Promise<{ failed: string }> {
  const reason = error instanceof CmJobFailed ? error.reason : 'tool_failed';
  const message = error instanceof Error ? error.message : String(error);
  jobLog.warn({ err: error, reason }, 'ロゴ作りの仕事が失敗した');
  await queues.registry.add(
    'register-cm-failed',
    {
      kind: 'register-cm-failed',
      logoId: payload.logoId,
      attempt: payload.attempt,
      step: payload.kind,
      reason,
      message: message.slice(0, 2000),
    },
    { jobId: jobIds.registryCmLogo(payload.logoId, 'failed', payload.attempt, payload.kind) },
  );
  return { failed: reason };
}

/**
 * ロゴ作り（解析・確かめ）のworkerを始める。
 *
 * @param options - workerの設定
 * @returns 起動したBullMQのworker
 */
export function startCmLogoWorker(options: CmLogoWorkerOptions): Worker<CmLogoPayload> {
  const { redis, queues, log } = options;
  // 利用者が待つジョブなので、動いている番組ごとの検出（nice 19）より上の優先度で動かす
  const priority = { ...findLowPriorityTools(), level: 'interactive' as const };

  const processor = async (job: Job<CmLogoPayload>, token?: string) => {
    const payload = cmLogoPayloadSchema.parse(job.data);
    const jobLog = log.child({ jobId: job.id, logoId: payload.logoId, kind: payload.kind });
    const later = async (reason: string, delayMs: number): Promise<never> => {
      jobLog.info({ reason, delayMs }, 'ロゴ作りの仕事をあとで始める');
      await job.moveToDelayed(Date.now() + delayMs, token);
      throw new DelayedError();
    };

    const cancelKey = redisKeys.cmLogoCancel(payload.logoId);
    if ((await redis.exists(cancelKey)) > 0) return { cancelled: true } as const;
    if ((await redis.exists(redisKeys.convertDrain)) > 0) {
      return later('更新のため止めている', BUSY_DELAY_MS);
    }
    // 録画用のディスクが外れているあいだは、画像の保存先を作らず、元の映像が見えないのを失敗にしない
    const missing = await missingStorage(options.storageGuard);
    if (missing !== null)
      return later(`録画用のディスクが見つからない（${missing}）`, BUSY_DELAY_MS);
    // 優先度つきのジョブはprioritizedに入る
    const urgentWaiting =
      (await queues.convertUrgent.getJobCountByTypes('waiting', 'prioritized')) +
      (await queues.convertRing.getJobCountByTypes('waiting', 'prioritized'));
    if (urgentWaiting > 0) {
      return later('急ぎの変換が待っている', BUSY_DELAY_MS);
    }
    const lock = await tryAcquireLock(redis, options.workerName, LOCK_TTL_MS, redisKeys.cmLogoLock);
    if (lock === null) return later('ほかのロゴ作りが動いている', BUSY_DELAY_MS);

    const cancel = new AbortController();
    const poll = setInterval(() => {
      redis
        .exists(cancelKey)
        .then((found) => {
          if (found > 0) cancel.abort();
        })
        .catch(() => undefined);
    }, options.cancelPollMs ?? CANCEL_POLL_MS);
    const renew = setInterval(() => {
      lock.renew().catch(() => undefined);
    }, LOCK_RENEW_MS);

    const deps: CmJobDeps = {
      ffmpeg: options.ffmpeg,
      ffprobe: options.ffprobe,
      cm: options.cm,
      priority,
      registry: queues.registry,
      redis,
      config: options.config,
      log: jobLog,
      signal: AbortSignal.any([options.stopSignal, cancel.signal]),
    };
    // 前の試行（workerの停止で中断したもの）の進み具合を消す。画面が古い割合を出したままにしない
    await job
      .updateProgress({ kind: payload.kind, worker: options.workerName })
      .catch(() => undefined);
    const progress = {
      id: job.id ?? `${payload.kind}-${payload.logoId}`,
      updateProgress: (value: Record<string, unknown>) =>
        job.updateProgress({ ...value, worker: options.workerName }),
    };
    try {
      switch (payload.kind) {
        case 'logo-frames':
          // このキューに残っている場面のジョブも受ける（場面のジョブの積み先はcm-logo-frame）
          return await runLogoFrames(deps, payload, progress);
        case 'logo-scan':
          return await runLogoScan(deps, payload, progress);
        case 'logo-check':
          return await runLogoCheck(deps, payload, progress);
      }
    } catch (error) {
      if (cancel.signal.aborted) {
        jobLog.info('ロゴ作りの仕事を中止した');
        return { cancelled: true } as const;
      }
      if (options.stopSignal.aborted) {
        // 失敗にせず待ちに戻す（試行の回数は使わない）。新しいworkerが最初からやり直す
        return await later('workerを止めた（あとで最初からやり直す）', STOP_DELAY_MS);
      }
      return await registerFailure(queues, jobLog, payload, error);
    } finally {
      clearInterval(poll);
      clearInterval(renew);
      await lock.release().catch(() => undefined);
    }
  };

  const worker = new Worker<CmLogoPayload>(queueNames.cmLogo, processor, {
    connection: redis,
    prefix: BULL_PREFIX,
    concurrency: 1,
    maxStalledCount: 3,
    // 長い解析（数分）の間も、止まったとみなされないように
    lockDuration: 120_000,
  });
  worker.on('error', (error) => {
    log.error({ err: error, queue: worker.name }, 'キューの処理でエラー');
  });
  worker.on('failed', (job, error) => {
    log.error({ err: error, queue: worker.name, jobId: job?.id }, 'ロゴ作りのジョブが失敗した');
  });
  return worker;
}

/** 場面の1枚を同時に出す数（マシンごと）。CPUは少しなので、解析・確かめと並んで動かす */
const FRAME_CONCURRENCY = 2;

/**
 * 場面の1枚のworkerを始める（cm-logo-frameキュー）。ロックを取らず、ほかのロゴ作り・検出・変換の後ろに並ばない。
 *
 * @param options - workerの設定
 * @returns 起動したBullMQのworker
 */
export function startCmLogoFrameWorker(
  options: Omit<CmLogoWorkerOptions, 'cancelPollMs'>,
): Worker<CmLogoFramePayload> {
  const { queues, log } = options;
  const priority = { ...findLowPriorityTools(), level: 'interactive' as const };

  const processor = async (job: Job<CmLogoFramePayload>, token?: string) => {
    const payload = cmLogoFramePayloadSchema.parse(job.data);
    const jobLog = log.child({ jobId: job.id, logoId: payload.logoId, kind: payload.kind });
    const missing = await missingStorage(options.storageGuard);
    if (missing !== null) {
      jobLog.info(
        { delayMs: BUSY_DELAY_MS },
        `録画用のディスクが見つからないので、場面はあとで出す（${missing}）`,
      );
      await job.moveToDelayed(Date.now() + BUSY_DELAY_MS, token);
      throw new DelayedError();
    }
    const deps: CmJobDeps = {
      ffmpeg: options.ffmpeg,
      ffprobe: options.ffprobe,
      cm: options.cm,
      priority,
      registry: queues.registry,
      redis: options.redis,
      config: options.config,
      log: jobLog,
      signal: options.stopSignal,
    };
    try {
      return await runLogoFrames(deps, payload, {
        id: job.id ?? `${payload.kind}-${payload.logoId}`,
        updateProgress: (value) => job.updateProgress({ ...value, worker: options.workerName }),
      });
    } catch (error) {
      if (options.stopSignal.aborted) {
        jobLog.info({ delayMs: STOP_DELAY_MS }, 'workerを止めたので、場面はあとで出す');
        await job.moveToDelayed(Date.now() + STOP_DELAY_MS, token);
        throw new DelayedError();
      }
      return await registerFailure(queues, jobLog, payload, error);
    }
  };

  const worker = new Worker<CmLogoFramePayload>(queueNames.cmLogoFrame, processor, {
    connection: options.redis,
    prefix: BULL_PREFIX,
    concurrency: FRAME_CONCURRENCY,
    maxStalledCount: 3,
  });
  worker.on('error', (error) => {
    log.error({ err: error, queue: worker.name }, 'キューの処理でエラー');
  });
  worker.on('failed', (job, error) => {
    log.error({ err: error, queue: worker.name, jobId: job?.id }, '場面のジョブが失敗した');
  });
  return worker;
}
