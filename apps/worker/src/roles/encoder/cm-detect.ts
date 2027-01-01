/**
 * 番組ごとのCM検出ジョブを処理するロール。CMのツールが揃ったencoderだけが取る。
 *
 * - キュー：`cm-detect`（ペイロードは`@mirune/shared/queue`の`cmDetectPayloadSchema`。workerが受け取ったらparseする）
 * - 積む側：coordinator（`roles/coordinator/cm-detect.ts`）。結果はregistryキューで返す
 * - 再試行：ツールの失敗は2回まで再試行する（BullMQ。5分 → 25分）。同じ入力なら同じ結果になる（冪等）
 * - 最後まで失敗したとき：最後の試行も失敗したらfailedを登録する（通知はしない）
 *
 * ツールは`ionice -c3 nice -n 19`で動かす。変換と視聴を優先し、止める理由（cm-detect-gate.ts）がある間は新しく始めない：
 * どの番組にも当てはまる理由ならWorkerを止め、時間帯の外なら、上書きの近い番組だけを動かして、ほかは後に回す。
 * 同時に調べる数は、変換の順番待ちがなく視聴のための変換が動いていないときだけマシンの上限（設定、既定1）まで、
 * ほかのときは1本。数を減らしても動いているものは止めない（Workerのconcurrencyを数秒ごとに変える）。
 * 録画データは、変換が残したものを使う：同じ番組の変換がまだなら後に回し、別のマシンが持っていれば、
 * そのマシンが受け付けている間は任せる。
 * workerが止まるとき（更新の入れ替えなど）は、ツールを止め（SIGTERM、聞かなければCM_KILL_GRACE_MSでSIGKILL）、失敗にせずに
 * 少しあとへ戻す（moveToDelayed。試行の回数は使わず、止まったジョブ（stalled）の数にも入らない）。コピーした（引き取った）
 * 録画データは作業領域にマーカーつきで残り、次の試行がコピーし直さずに使う（jobs/cm/cm-detect.ts）。更新のコマンドは
 * CMの解析の終わりを待たない。
 *
 * @see docs/design/cm-detection.md §4.5
 * @see docs/design/cm-detection.md §4.7
 * @see docs/design/cm-detection.md §4.22
 * @see docs/design/cm-detection.md §10
 * @module
 */
import { rm, stat } from 'node:fs/promises';
import { type Job, DelayedError, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import {
  CM_DETECT_CONCURRENCY_DEFAULT,
  CM_DETECT_CONVERT_WAIT_MAX_MS,
  CM_SOURCE_AFFINITY_MS,
  STORAGE_MARKER_LABELS,
  TRANSCODES_POLL_MS,
  parseTranscodeCount,
  parseWorkerSettings,
} from '@mirune/shared/domain';
import {
  BULL_PREFIX,
  type CmDetectPayload,
  type MiruneQueues,
  cmDetectPayloadSchema,
  jobIds,
  queueNames,
  redisKeys,
} from '@mirune/shared/queue';
import { findLowPriorityTools } from '../../adapters/cm/priority';
import type { StorageMarkerGuard } from '../../adapters/storage-marker';
import type { CmToolchain } from '../../adapters/toolchain';
import {
  CmDetectLater,
  type CmDetectDeps,
  cmDetectWorkDir,
  registerCmDetect,
  runCmDetect,
} from '../../jobs/cm/cm-detect';
import { type CmSourceStore, hasCmSource, readCmSourceRecord } from '../../jobs/cm/shared-source';
import {
  CM_DETECT_BLOCK_LABELS,
  CM_DETECT_SOON_MS,
  type CmDetectGateInput,
  cmDetectBlock,
  cmDetectAccepting,
  cmDetectCommonBlock,
  cmDetectSlots,
} from './cm-detect-gate';

/** 止める理由があったときに、そのジョブをもう一度見にくるまでの間 */
const BLOCKED_DELAY_MS = 60_000;
/** 時間帯の外で後に回すときの間 */
const OUT_OF_WINDOW_DELAY_MS = 10 * 60_000;
/** workerが止まるときに、ジョブを待ちに戻す時間（ミリ秒） */
const STOP_DELAY_MS = 10_000;
/** 同じ番組の変換が終わるのを待つときの間（変換が録画データを残したら、coordinatorが前に出す） */
export const CONVERT_WAIT_DELAY_MS = 5 * 60_000;
/** 別のマシンが録画データを持っているときに、そのマシンに任せる間 */
export const AFFINITY_DELAY_MS = 2 * 60_000;
/** このマシンが受け付けている数（redisKeys.workerCmDetect。cmDetectAccepting）の期限（秒） */
const SLOTS_TTL_SECONDS = 30;

/** 変換のジョブが待ち・実行中か（同じ番組の変換を待つ） */
const PENDING_STATES = new Set(['waiting', 'prioritized', 'delayed', 'active', 'waiting-children']);

/** 番組ごとの検出のworkerの設定 */
export interface CmDetectWorkerOptions {
  /** BullMQと状況の読み取りに使うRedis接続 */
  redis: Redis;
  /** 結果を登録するキューと、変換の待ちを数えるキュー */
  queues: Pick<MiruneQueues, 'registry' | 'convert' | 'convertUrgent' | 'convertRing'>;
  /** このマシンのworkerの名前（Redisのキーに使う） */
  workerName: string;
  /** ffprobeの実行ファイルのパス */
  ffprobe: string;
  /** CMのツール */
  cm: CmToolchain;
  /** CMのジョブの設定 */
  config: CmDetectDeps['config'];
  /** ログの出力先 */
  log: Logger;
  /** workerを止めるときに中断するシグナル */
  stopSignal: AbortSignal;
  /** 変換が残した録画データの保存先（このマシンの作業領域） */
  sources: CmSourceStore;
  /** 止める理由を見直す間隔。テストで短くする */
  pollMs?: number;
  /** 保存先のマーカーの確かめ。変換済み・全録の録画先のディスクが外れているあいだは、読めないのを失敗にせず待つ。なければ確かめない */
  storageGuard?: StorageMarkerGuard;
}

/** 起動した番組ごとの検出のworker */
export interface CmDetectWorker {
  /** BullMQのworker */
  worker: Worker<CmDetectPayload>;
  /** このマシンでいま調べている行（cm_analysesのID）。片づけが作業領域を消さないように */
  running: () => ReadonlySet<number>;
  /** workerと見直しのタイマーを止める */
  close: () => Promise<void>;
}

/**
 * 番組ごとの検出のworkerを始める。
 *
 * @param options - workerの設定
 * @returns workerと、いま調べている行、止めるための`close`
 */
export function startCmDetectWorker(options: CmDetectWorkerOptions): CmDetectWorker {
  const { redis, queues, log, workerName } = options;
  const priority = findLowPriorityTools();

  const readGate = async (): Promise<CmDetectGateInput & { limit: number }> => {
    const [drain, transcodes, urgent, waiting, lock, settings] = await Promise.all([
      redis.exists(redisKeys.convertDrain),
      redis.get(redisKeys.workerTranscodes(workerName)),
      // 優先度つきのジョブはprioritizedに入る
      // 全録から外した局の録画の変換（convert-ring）も急ぎの変換と同じに数える
      Promise.all([
        queues.convertUrgent.getJobCountByTypes('waiting', 'prioritized'),
        queues.convertRing.getJobCountByTypes('waiting', 'prioritized'),
      ]).then(([a, b]) => a + b),
      queues.convert.getJobCountByTypes('waiting', 'prioritized'),
      redis.exists(redisKeys.cmLogoLock),
      redis.hgetall(redisKeys.workerSettings(workerName)),
    ]);
    const parsed = parseWorkerSettings(settings);
    return {
      now: new Date(),
      draining: drain > 0,
      transcodes: parseTranscodeCount(transcodes),
      urgentWaiting: urgent,
      convertWaiting: waiting,
      cmLogoBusy: lock > 0,
      windowStart: parsed?.windowStart ?? null,
      windowEnd: parsed?.windowEnd ?? null,
      limit: parsed?.cmDetectConcurrency ?? CM_DETECT_CONCURRENCY_DEFAULT,
    };
  };

  /** このマシンで動いている検出（取って判定を通ったもの） */
  const running = new Set<number>();

  /**
   * 録画データの保存先から、いま始めるか後に回すかを決める。後に回すなら理由と間。
   * 上書きまで6時間を切った番組は待たない（DRを失うと調べられない）。
   *
   * @param payload - 検出のジョブのペイロード
   * @param job - BullMQのジョブ（積まれた時刻を、変換を待つ上限の判定に使う）
   * @returns 後に回す理由と間（ミリ秒）。いま始めてよいならnull
   */
  const sourceDefer = async (
    payload: CmDetectPayload,
    job: Job<CmDetectPayload>,
  ): Promise<{ reason: string; delayMs: number } | null> => {
    const nowMs = Date.now();
    if (payload.overwriteAtMs !== null && payload.overwriteAtMs - nowMs < CM_DETECT_SOON_MS) {
      return null;
    }
    // このマシンに残っていれば、それを使う
    if (
      payload.recordingId !== undefined &&
      (await hasCmSource(options.sources, payload.recordingId))
    ) {
      return null;
    }
    // 別のマシンが持っていて、そのマシンが受け付けていれば任せる（残してからCM_SOURCE_AFFINITY_MSまで）
    const record =
      payload.recordingId === undefined
        ? null
        : await readCmSourceRecord(redis, payload.recordingId);
    if (
      record !== null &&
      record.worker !== workerName &&
      nowMs - record.keptAtMs < CM_SOURCE_AFFINITY_MS
    ) {
      const slots = Number(await redis.get(redisKeys.workerCmDetect(record.worker)));
      if (Number.isFinite(slots) && slots > 0) {
        return { reason: '別のマシンが録画データを持っている', delayMs: AFFINITY_DELAY_MS };
      }
    }
    // 同じ番組の変換がまだなら、変換が残す録画データを待つ（積んでからCM_DETECT_CONVERT_WAIT_MAX_MSまで）
    if (
      payload.convertMediaId !== undefined &&
      nowMs - job.timestamp < CM_DETECT_CONVERT_WAIT_MAX_MS
    ) {
      const id = jobIds.convert(payload.convertMediaId);
      for (const queue of [queues.convertUrgent, queues.convertRing, queues.convert]) {
        const convert = await queue.getJob(id);
        if (convert === undefined) continue;
        if (PENDING_STATES.has(await convert.getState())) {
          return { reason: '同じ番組の変換が終わるのを待つ', delayMs: CONVERT_WAIT_DELAY_MS };
        }
      }
    }
    return null;
  };

  const detect = async (
    job: Job<CmDetectPayload>,
    payload: CmDetectPayload,
    jobLog: Logger,
    later: (reason: string, delayMs: number) => Promise<never>,
  ) => {
    const startedAtMs = Date.now();
    const deps: CmDetectDeps = {
      ffprobe: options.ffprobe,
      cm: options.cm,
      priority,
      registry: queues.registry,
      redis,
      config: options.config,
      log: jobLog,
      signal: options.stopSignal,
      sources: options.sources,
    };
    try {
      const result = await runCmDetect(deps, payload, {
        id: job.id ?? `cm-detect-${payload.analysisId}`,
        updateProgress: (value) => job.updateProgress({ ...value, worker: workerName }),
      });
      return { outcome: result.outcome, skipReason: result.skipReason ?? null };
    } catch (error) {
      if (options.stopSignal.aborted) {
        // 失敗にせず待ちに戻す（試行の回数は使わない）。録画データは作業領域に残り、次の試行が使う
        jobLog.info(
          { attempt: job.attemptsMade + 1 },
          'workerを止めたので、CMの位置はあとで調べ直す',
        );
        return await later('workerを止めた', STOP_DELAY_MS);
      }
      if (error instanceof CmDetectLater) return await later(error.message, error.delayMs);
      const final = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      jobLog.warn(
        { err: error, attempt: job.attemptsMade + 1, final },
        'CMの位置を調べられなかった',
      );
      if (!final) throw error;
      // 次の試行のために残した録画データは、もう要らない
      await rm(cmDetectWorkDir(options.config.workDir, payload), {
        recursive: true,
        force: true,
      }).catch(() => undefined);
      const message = error instanceof Error ? error.message : String(error);
      await registerCmDetect(
        queues.registry,
        payload,
        {
          outcome: 'failed',
          originPts: null,
          playOriginPts: null,
          matchRate: null,
          segments: [],
          durationMs: null,
          error: message.slice(0, 2000),
          metrics: { attempts: job.attemptsMade + 1 },
        },
        { startedAtMs, finishedAtMs: Date.now() },
      );
      return { outcome: 'failed' } as const;
    }
  };

  const ringVisible = async (): Promise<boolean> => {
    const root = options.config.ringRoot;
    if (root === undefined) return false;
    return stat(root).then(
      (info) => info.isDirectory(),
      () => false,
    );
  };

  const processor = async (job: Job<CmDetectPayload>, token?: string) => {
    const payload = cmDetectPayloadSchema.parse(job.data);
    const jobLog = log.child({ jobId: job.id, analysisId: payload.analysisId });
    const later = async (reason: string, delayMs: number): Promise<never> => {
      jobLog.debug({ reason, delayMs }, 'CMの位置を調べるのをあとにする');
      await job.moveToDelayed(Date.now() + delayMs, token);
      throw new DelayedError();
    };
    // 全録から外した局の記録は、リングが見えるマシン（録画サーバーのencoder）だけが読める。見えないマシンは、
    // 取らずに後へ回す（失敗にしない。見えるマシンが取る）
    if (payload.ring !== undefined && !(await ringVisible())) {
      return later('リングが見えないマシンなので、見えるマシンに任せる', BLOCKED_DELAY_MS);
    }
    // 録画用のディスクが外れているあいだは、元の映像が見えず失敗になるので、始めない
    for (const kind of ['archive', 'ring'] as const) {
      if (options.storageGuard !== undefined && !(await options.storageGuard.check(kind))) {
        return later(
          `録画用のディスクが見つからない（${STORAGE_MARKER_LABELS[kind]}）`,
          BLOCKED_DELAY_MS,
        );
      }
    }
    const gate = await readGate();
    const block = cmDetectBlock(gate, payload.overwriteAtMs);
    if (block !== null) {
      return later(
        CM_DETECT_BLOCK_LABELS[block],
        block === 'window' ? OUT_OF_WINDOW_DELAY_MS : BLOCKED_DELAY_MS,
      );
    }
    // 同時に調べる数を減らす前に取った分（2本目の条件が崩れた）は、後に回す
    if (running.size >= cmDetectSlots(gate, gate.limit)) {
      return later('同時に調べる数に達している', BLOCKED_DELAY_MS);
    }
    running.add(payload.analysisId);
    try {
      const defer = await sourceDefer(payload, job).catch((error: unknown) => {
        jobLog.warn({ err: error }, '録画データの置き場を確かめられなかった（取り出す）');
        return null;
      });
      if (defer !== null) return await later(defer.reason, defer.delayMs);
      return await detect(job, payload, jobLog, later);
    } finally {
      running.delete(payload.analysisId);
    }
  };

  const worker = new Worker<CmDetectPayload>(queueNames.cmDetect, processor, {
    connection: redis,
    prefix: BULL_PREFIX,
    concurrency: 1,
    maxStalledCount: 3,
    // ツールは1本で数分〜十数分動く。止まったとみなされないように
    lockDuration: 120_000,
    autorun: false,
  });
  worker.on('error', (error) => {
    log.error({ err: error, queue: worker.name }, 'キューの処理でエラー');
  });
  worker.on('failed', (job, error) => {
    log.warn(
      { err: error, queue: worker.name, jobId: job?.id },
      'CMの位置を調べるジョブが失敗した',
    );
  });

  // どの番組にも当てはまる止める理由がある間は、取りにいかない（ジョブを順に後へ回し続けないように）。
  // 同時に調べる数（変換の順番待ちと視聴で決まる）も、ここで変える
  let started = false;
  let paused = false;
  let checking = false;
  const apply = async () => {
    if (checking || options.stopSignal.aborted) return;
    checking = true;
    try {
      const gate = await readGate();
      const slots = cmDetectSlots(gate, gate.limit);
      // ほかのマシンが、録画データを持つこのマシンに任せるか決めるのに使う（0は取らない。時間帯の外も0）
      await redis
        .set(
          redisKeys.workerCmDetect(workerName),
          String(cmDetectAccepting(gate, gate.limit)),
          'EX',
          SLOTS_TTL_SECONDS,
        )
        .catch(() => undefined);
      if (slots > 0 && worker.concurrency !== slots) {
        log.info({ from: worker.concurrency, to: slots }, 'CMの位置を同時に調べる数を変えた');
        worker.concurrency = slots;
      }
      const block = slots === 0 ? cmDetectCommonBlock(gate) : null;
      if (!started) {
        if (block !== null) return;
        started = true;
        worker.run().catch((error: unknown) => {
          log.error(
            { err: error, queue: worker.name },
            'CMの位置を調べるジョブの取り出しが止まった',
          );
        });
        log.info('CMの位置を調べるジョブを取り始めた');
        return;
      }
      if (block !== null && !paused) {
        paused = true;
        await worker.pause(true);
        log.info(
          { reason: CM_DETECT_BLOCK_LABELS[block] },
          'CMの位置を調べるジョブを取るのを止めた',
        );
      } else if (block === null && paused) {
        paused = false;
        void worker.resume();
        log.info('CMの位置を調べるジョブを取るのを再開した');
      }
    } catch (error) {
      log.warn({ err: error }, 'CMの位置を調べてよいかを確かめられなかった');
    } finally {
      checking = false;
    }
  };
  void apply();
  const timer = setInterval(() => {
    void apply();
  }, options.pollMs ?? TRANSCODES_POLL_MS);

  return {
    worker,
    running: () => running,
    close: async () => {
      clearInterval(timer);
      await worker.close();
      await redis.del(redisKeys.workerCmDetect(workerName)).catch(() => undefined);
    },
  };
}
