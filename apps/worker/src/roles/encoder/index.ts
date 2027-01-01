/**
 * encoderロール。変換ジョブと、残した番組の放送画質のコピーと、CM・字幕・文字起こしなどの解析ジョブを処理する。
 *
 * - キュー：`convert`・`convert-urgent`・`convert-ring`（ペイロードは`convertPayloadSchema`）、`keep-copy`（`keepCopyPayloadSchema`）、
 *   録画の書き出しの`export`（`export.ts`）。
 *   どちらも`@mirune/shared/queue`で、workerが受け取ったらparseする。ほかに、解析のキュー（cm-logo・cm-detect・cm-origin・
 *   caption-extract・storyboard・transcribe・telop-ocr）を、同じディレクトリのファイルが処理する
 * - 積む側：coordinator（変換は突き合わせとwebからの依頼、コピーは「残す」の操作）。結果はregistryキューで返す
 * - 再試行：変換は1分 → 5分 → 25分（`convertBackoffDelayMs`）。条件が整うまで待つもの（{@link RetryLater}）と、workerを止めるときの中断は、
 *   試行の回数を使わずにあとへ戻す。変換は同じ入力から作り直すだけなので、再実行しても安全（冪等）
 * - 最後まで失敗したとき：failedを登録する。coordinatorが通知し、DR（放送画質）を保存先へコピーして残す
 *
 * DBにはつながず、Redis、mirakc A、ファイルシステムだけに触る。変換のツール（tsreplace、NVEncC、ffmpeg、ffprobe）が
 * 揃わなければ変換は起動しない（コピーはツールが要らないので、そのまま動かす）。
 *
 * @see docs/design/skeleton.md §4.3
 * @see docs/design/skeleton.md §4.5
 * @module
 */
import { stat } from 'node:fs/promises';
import { type Job, DelayedError, Worker } from 'bullmq';
import { createNvencEncoder } from '../../adapters/encoders/nvencc';
import { createQsvEncoder } from '../../adapters/encoders/qsvencc';
import { findRenderNode } from '../../adapters/encoders/render-node';
import { createVceEncoder } from '../../adapters/encoders/vceencc';
import { usableEncoders } from '../../adapters/encoders/probe';
import { availableEncoders, selectEncoder } from '../../adapters/encoders/select';
import { createSoftwareEncoder } from '../../adapters/encoders/software';
import type { VideoEncoder } from '../../adapters/encoders/types';
import {
  detectCmVersions,
  detectEncoderVersion,
  detectVersions,
  resolveCmToolchain,
  resolveTool,
  resolveToolchain,
} from '../../adapters/toolchain';
import { storageMarkerGuardFromEnv } from '../../adapters/storage-marker';
import { RetryLater, runConvert } from '../../jobs/convert';
import { startExportWorker } from './export';
import { sweepConvertWork } from '../../jobs/convert-sweep';
import { createRedecoder } from '../../adapters/redecode';
import {
  TRANSCODES_POLL_MS,
  type EncoderId,
  type WorkerSettings,
  effectiveConcurrency,
  parseTranscodeCount,
  parseWorkerSettings,
} from '@mirune/shared/domain';
import { KeepCopyCancelled, runKeepCopy } from '../../jobs/keep-copy';
import {
  BULL_PREFIX,
  CONVERT_BACKOFF_TYPE,
  CONVERT_DRAIN_AWARE_TTL_SECONDS,
  type ConvertPayload,
  type KeepCopyPayload,
  convertBackoffDelayMs,
  convertPayloadSchema,
  createQueues,
  createRedisConnection,
  keepCopyPayloadSchema,
  queueNames,
  redisKeys,
} from '@mirune/shared/queue';
import type { RoleContext, RunningRole } from '../types';
import { createAsrClient } from '../../adapters/asr/client';
import { startCaptionExtractWorker } from './caption-extract';
import { startCmDetectWorker } from './cm-detect';
import { startCmLogoFrameWorker, startCmLogoWorker } from './cm-logo';
import { startCmOriginWorker } from './cm-origin';
import { startCmSourceSweeper } from './cm-source';
import { startStoryboardWorker } from './storyboard';
import type { CmSourceStore } from '../../jobs/cm/shared-source';
import { PrioritySemaphore, SemaphoreBlocked } from './semaphore';
import { startTelopOcr } from './telop-ocr';
import { startTranscribe } from './transcribe';
import { ConvertThrottle, NORMAL_PRIORITY, type PausableWorker, URGENT_PRIORITY } from './throttle';

/** ツールが足りないときに「後で」にする間（ミリ秒）。止めるときにも使う */
const STOP_DELAY_MS = 10_000;

/** 変換する時間帯の外で取り下げた変換を、もう一度見にくるまでの間。時間帯に入れば、そのあと取られる */
const OUT_OF_WINDOW_DELAY_MS = 30_000;

/** 利用者が変換を取り消したか（Redisのシグナル）を見る間隔。取り消しから数秒で外部コマンドを止める */
const CANCEL_POLL_MS = 2_000;

/** 設定画面の値（Redisのhash）を読み直す間隔。視聴の数はもっと短い間隔で読む（TRANSCODES_POLL_MS） */
const SETTINGS_REFRESH_MS = 60_000;

/**
 * encoderロールを起動する。変換ジョブ（convert、convert-urgent、convert-ring）と、放送画質のコピー（keep-copy）、
 * 各種の解析ジョブのworkerを作る。
 *
 * @param context - ロールの起動の文脈（環境変数、workerの名前、ログ、GPUの立て直し）
 * @param timings - 確認の間隔。テストで短くする
 * @returns 起動したロール。`stop`で、処理中のものが終わるのを待って止める
 */
export async function startEncoder(
  { env, workerName, log, gpuGuard }: RoleContext,
  timings: { pollMs?: number; settingsRefreshMs?: number; cancelPollMs?: number } = {},
): Promise<RunningRole> {
  const redis = createRedisConnection(env.REDIS_URL);
  const queues = createQueues(redis);
  const stopController = new AbortController();
  // 保存先のマーカー（録画用のディスクが外れているあいだ、ルートのディスクへ書かない。docs/design/installer.md §17.3）
  const storageGuard = storageMarkerGuardFromEnv(env);

  // 放送画質のコピー。1本ずつ（大きな読み書きで、変換と取り合わない）。再試行は変換と同じ1分 → 5分 → 25分
  const keepCopyDeps = {
    registry: queues.registry,
    config: { archiveRoot: env.MIRUNE_ARCHIVE_ROOT, ringRoot: env.MIRUNE_RING_ROOT },
    storageGuard,
    log: log.child({ role: 'encoder', queue: 'keep-copy' }),
    signal: stopController.signal,
  };
  // 変換マシンを足した構成でも、コピーはキュー全体で1本（全録のディスクを読む本数を増やさない。docs/design/dr-store.md §2.3）
  queues.keepCopy.setGlobalConcurrency(1).catch((error: unknown) => {
    keepCopyDeps.log.warn({ err: error }, 'コピーの同時数（キュー全体）を設定できなかった');
  });
  const keepCopyWorker = new Worker(
    queueNames.keepCopy,
    async (job: Job<KeepCopyPayload>, token?: string) => {
      const payload = keepCopyPayloadSchema.parse(job.data);
      try {
        return await runKeepCopy(
          {
            ...keepCopyDeps,
            // 「残すのをやめる」のシグナル（coordinatorが置く）を見て、コピーを止める
            isCancelled: async () =>
              (await redis.exists(redisKeys.keepCopyCancel(payload.mediaId))) > 0,
            // 全録の書き込みが遅れている印（coordinatorのhealthが置く）。ある間は始めず、コピー中なら読み書きを止めて待つ
            isHeld: async () => (await redis.exists(redisKeys.storeCopyHold)) > 0,
            // 進み具合は、coordinatorがkeepsにコピーして画面に出す
            onProgress: (percent) => {
              void job.updateProgress({ percent }).catch(() => undefined);
            },
          },
          payload,
          { id: job.id ?? String(payload.mediaId), attemptsMade: job.attemptsMade },
        );
      } catch (error) {
        // 止められた：失敗ではない。何も登録せずに終わる（coordinatorが、必要なら積み直す）
        if (error instanceof KeepCopyCancelled) {
          keepCopyDeps.log.info({ jobId: job.id, mediaId: payload.mediaId }, 'コピーを止めた');
          return { cancelled: true } as const;
        }
        // 条件が整うまで待つ（録画が終わっていない、空きがない）。試行回数は使わない
        if (error instanceof RetryLater) {
          keepCopyDeps.log.warn(
            {
              jobId: job.id,
              mediaId: payload.mediaId,
              reason: error.message,
              delayMs: error.delayMs,
            },
            'コピーをあとでやり直す',
          );
          await job.moveToDelayed(Date.now() + error.delayMs, token);
          throw new DelayedError();
        }
        // 止めるときの中断は、失敗にせず（試行回数を使わず）あとでやり直す
        if (stopController.signal.aborted) {
          await job.moveToDelayed(Date.now() + STOP_DELAY_MS, token);
          throw new DelayedError();
        }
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
            ? convertBackoffDelayMs(attemptsMade, env.MIRUNE_CONVERT_BACKOFF_BASE_MS)
            : 60_000,
      },
    },
  );
  keepCopyWorker.on('error', (error) => {
    keepCopyDeps.log.error({ err: error, queue: keepCopyWorker.name }, 'キューの処理でエラー');
  });
  keepCopyWorker.on('failed', (job, error) => {
    keepCopyDeps.log.error(
      { err: error, queue: keepCopyWorker.name, jobId: job?.id },
      '放送画質のコピーのジョブが失敗した',
    );
  });
  // 録画の書き出し（docs/design/export.md）。書き出し用の置き場所があるマシンのみ受ける
  const exportWorker =
    env.MIRUNE_EXPORT_DIR === undefined
      ? null
      : startExportWorker({
          redis,
          queues,
          exportDir: env.MIRUNE_EXPORT_DIR,
          installId: env.MIRUNE_INSTALL_ID ?? '',
          archiveRoot: env.MIRUNE_ARCHIVE_ROOT,
          storageGuard,
          backoffBaseMs: env.MIRUNE_CONVERT_BACKOFF_BASE_MS,
          log: log.child({ role: 'encoder', queue: queueNames.export }),
          stopSignal: stopController.signal,
        });
  // CMスキップのロゴ作り（cm-logo）と番組ごとの検出（cm-detect）。CMのツールとffmpeg・ffprobeが揃っていれば、
  // 変換のツールがなくても動かす（変換はNVEncCのあるマシンだけだが、CMのツールはCPUだけで動く）
  const cmTools = resolveCmToolchain(process.env);
  const ffmpegForCm = resolveTool('ffmpeg', {
    PATH: process.env.PATH,
    ...(env.MIRUNE_BIN_FFMPEG === undefined ? {} : { MIRUNE_BIN_FFMPEG: env.MIRUNE_BIN_FFMPEG }),
  });
  const ffprobeForCm = resolveTool('ffprobe', {
    PATH: process.env.PATH,
    ...(env.MIRUNE_BIN_FFPROBE === undefined ? {} : { MIRUNE_BIN_FFPROBE: env.MIRUNE_BIN_FFPROBE }),
  });
  const cmReady = cmTools.toolchain !== null && ffmpegForCm !== null && ffprobeForCm !== null;
  const cmLogoWorker =
    cmTools.toolchain !== null && ffmpegForCm !== null && ffprobeForCm !== null
      ? startCmLogoWorker({
          redis,
          queues,
          workerName,
          ffmpeg: ffmpegForCm,
          ffprobe: ffprobeForCm,
          cm: cmTools.toolchain,
          config: {
            workDir: env.MIRUNE_WORK_DIR,
            logDir: env.MIRUNE_LOG_DIR,
            archiveRoot: env.MIRUNE_ARCHIVE_ROOT,
            ringRoot: env.MIRUNE_RING_ROOT,
          },
          log: log.child({ role: 'encoder', queue: queueNames.cmLogo }),
          stopSignal: stopController.signal,
          storageGuard,
          ...(timings.cancelPollMs === undefined ? {} : { cancelPollMs: timings.cancelPollMs }),
        })
      : null;
  const cmLogoFrameWorker =
    cmTools.toolchain !== null && ffmpegForCm !== null && ffprobeForCm !== null
      ? startCmLogoFrameWorker({
          redis,
          queues,
          workerName,
          ffmpeg: ffmpegForCm,
          ffprobe: ffprobeForCm,
          cm: cmTools.toolchain,
          config: {
            workDir: env.MIRUNE_WORK_DIR,
            logDir: env.MIRUNE_LOG_DIR,
            archiveRoot: env.MIRUNE_ARCHIVE_ROOT,
            ringRoot: env.MIRUNE_RING_ROOT,
          },
          log: log.child({ role: 'encoder', queue: queueNames.cmLogoFrame }),
          stopSignal: stopController.signal,
          storageGuard,
        })
      : null;
  // 変換済みの再生の原点を読む（ffprobe 1回）。CMのツールは要らないので、ffprobeがあれば取る
  const cmOriginWorker =
    ffprobeForCm !== null
      ? startCmOriginWorker({
          redis,
          queues,
          ffprobe: ffprobeForCm,
          ffmpeg: ffmpegForCm,
          archiveRoot: env.MIRUNE_ARCHIVE_ROOT,
          log: log.child({ role: 'encoder', queue: queueNames.cmOrigin }),
        })
      : null;
  // 字幕の取り出し（docs/design/caption-search.md §2.3）。ffmpegだけで動くので、CMのツールやGPUがなくても取る
  const captionExtractWorker =
    ffmpegForCm !== null
      ? startCaptionExtractWorker({
          redis,
          queues,
          workerName,
          ffmpeg: ffmpegForCm,
          archiveRoot: env.MIRUNE_ARCHIVE_ROOT,
          log: log.child({ role: 'encoder', queue: queueNames.captionExtract }),
          stopSignal: stopController.signal,
          storageGuard,
        })
      : null;
  // ストーリーボード（docs/design/storyboard.md）。ffmpegとffprobeだけで動く
  const storyboardWorker =
    ffmpegForCm !== null && ffprobeForCm !== null
      ? startStoryboardWorker({
          redis,
          queues,
          workerName,
          ffmpeg: ffmpegForCm,
          ffprobe: ffprobeForCm,
          archiveRoot: env.MIRUNE_ARCHIVE_ROOT,
          workDir: env.MIRUNE_WORK_DIR,
          log: log.child({ role: 'encoder', queue: queueNames.storyboard }),
          stopSignal: stopController.signal,
          storageGuard,
        })
      : null;
  // 音声の文字起こし（docs/design/transcript-search.md §7.3）。MIRUNE_ASR_URLがなければ受けず、状況に「入れていない」と書く。
  // 変換の同時数の管理は、変換のツールが揃ったあとに作るので、あとから渡す
  let semaphoreRef: PrioritySemaphore | null = null;
  const transcribeRunning = startTranscribe({
    redis,
    queues,
    workerName,
    asr: env.MIRUNE_ASR_URL === undefined ? null : createAsrClient({ baseUrl: env.MIRUNE_ASR_URL }),
    ffmpeg: ffmpegForCm,
    ffprobe: ffprobeForCm,
    archiveRoot: env.MIRUNE_ARCHIVE_ROOT,
    workDir: env.MIRUNE_WORK_DIR,
    converting: () => semaphoreRef?.activeCount ?? 0,
    log: log.child({ role: 'encoder', queue: queueNames.transcribe }),
    stopSignal: stopController.signal,
    storageGuard,
  });
  // テロップの読み取り（docs/design/transcript-search.md §8.3）。文字起こしと同じasrを使い、文字起こしのあとに動く
  const telopRunning = startTelopOcr({
    redis,
    queues,
    workerName,
    asr: env.MIRUNE_ASR_URL === undefined ? null : createAsrClient({ baseUrl: env.MIRUNE_ASR_URL }),
    ffmpeg: ffmpegForCm,
    ffprobe: ffprobeForCm,
    archiveRoot: env.MIRUNE_ARCHIVE_ROOT,
    workDir: env.MIRUNE_WORK_DIR,
    converting: () => semaphoreRef?.activeCount ?? 0,
    log: log.child({ role: 'encoder', queue: queueNames.telopOcr }),
    stopSignal: stopController.signal,
    storageGuard,
  });
  // 変換でコピーした録画データを、CMの位置を調べるために残す保存先（docs/design/cm-detection.md §4.22）。番組ごとの検出が
  // このマシンで動くときだけ使う（動かないマシンで残しても、ほかのマシンがコピーし直すだけになる）
  const cmSources: CmSourceStore | null = cmReady
    ? {
        workDir: env.MIRUNE_WORK_DIR,
        worker: workerName,
        redis,
        log: log.child({ role: 'encoder', area: 'cm-source' }),
      }
    : null;
  const cmDetectWorker =
    cmReady && cmSources !== null
      ? startCmDetectWorker({
          redis,
          queues,
          workerName,
          ffprobe: ffprobeForCm,
          cm: cmTools.toolchain,
          config: {
            workDir: env.MIRUNE_WORK_DIR,
            logDir: env.MIRUNE_LOG_DIR,
            archiveRoot: env.MIRUNE_ARCHIVE_ROOT,
            ringRoot: env.MIRUNE_RING_ROOT,
          },
          log: log.child({ role: 'encoder', queue: queueNames.cmDetect }),
          stopSignal: stopController.signal,
          sources: cmSources,
          storageGuard,
          ...(timings.pollMs === undefined ? {} : { pollMs: timings.pollMs }),
        })
      : null;
  const cmSourceSweeper =
    cmSources !== null && cmDetectWorker !== null
      ? startCmSourceSweeper({
          store: cmSources,
          running: cmDetectWorker.running,
          log: cmSources.log,
        })
      : null;
  if (cmLogoWorker === null) {
    log.warn(
      {
        role: 'encoder',
        missing: [
          ...cmTools.missing,
          ...(ffmpegForCm === null ? ['ffmpeg'] : []),
          ...(ffprobeForCm === null ? ['ffprobe'] : []),
        ],
      },
      'CMの位置を調べる道具が揃っていないので、ロゴ作りとCMの位置を調べる仕事は取らない',
    );
  } else if (cmTools.toolchain !== null) {
    log.info({ role: 'encoder', tools: await detectCmVersions(cmTools.toolchain) }, 'CMの道具');
  }

  const stopKeepCopy = async (): Promise<void> => {
    stopController.abort();
    cmSourceSweeper?.close();
    await Promise.all([
      keepCopyWorker.close(),
      exportWorker?.close(),
      cmLogoWorker?.close(),
      cmLogoFrameWorker?.close(),
      cmOriginWorker?.close(),
      cmDetectWorker?.close(),
      captionExtractWorker?.close(),
      storyboardWorker?.close(),
      transcribeRunning.close(),
      telopRunning.close(),
    ]);
  };
  const stopAll = async (): Promise<void> => {
    await stopKeepCopy();
    await queues.close();
    await redis.quit().catch(() => undefined);
  };

  // ツールを探す環境：PATHと、envで指定された実行ファイルの場所（MIRUNE_BIN_*）
  const toolEnv: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    ...Object.fromEntries(
      Object.entries(env).filter(
        (entry): entry is [string, string] =>
          entry[0].startsWith('MIRUNE_BIN_') && typeof entry[1] === 'string',
      ),
    ),
  };
  const { toolchain, missing } = resolveToolchain(toolEnv);
  if (toolchain === null) {
    log.error(
      { role: 'encoder', missing },
      '変換に必要な道具が見つからないので、変換は起動しない（放送画質のコピーのみ動かす）',
    );
    return { stop: stopAll };
  }
  // このマシンで使えるエンコーダー。使えるかは設定の読み直しのたびに選び直す（設定は後から変わる）
  const nvenccPath = resolveTool('nvencc', toolEnv);
  const qsvenccPath = resolveTool('qsvencc', toolEnv);
  const vceenccPath = resolveTool('vceencc', toolEnv);
  const tsreadexPath = resolveTool('tsreadex', toolEnv);
  const encoderTools = {
    tsreplace: toolchain.tsreplace,
    ffmpeg: toolchain.ffmpeg,
    nvencc: nvenccPath,
    qsvencc: qsvenccPath,
    vceencc: vceenccPath,
    renderNode: findRenderNode(env.MIRUNE_RENDER_NODE),
  };
  const available = await usableEncoders(encoderTools);
  const unusable = availableEncoders(encoderTools).filter((id) => !available.includes(id));
  if (unusable.length > 0) {
    log.warn(
      { role: 'encoder', unusable },
      'GPUでの試しの変換が通らないので、このエンコーダーは使わない',
    );
  }
  const encoders: Partial<Record<EncoderId, VideoEncoder>> = {};
  if (available.includes('nvenc') && nvenccPath !== null) {
    encoders.nvenc = createNvencEncoder(nvenccPath);
  }
  if (available.includes('qsv') && qsvenccPath !== null) {
    encoders.qsv = createQsvEncoder(qsvenccPath);
  }
  if (available.includes('amf') && vceenccPath !== null) {
    encoders.amf = createVceEncoder(vceenccPath);
  }
  if (available.includes('software')) encoders.software = createSoftwareEncoder(toolchain.ffmpeg);
  log.info(
    {
      role: 'encoder',
      tools: {
        ...(await detectVersions(toolchain)),
        nvencc: nvenccPath === null ? null : await detectEncoderVersion(nvenccPath),
        qsvencc: qsvenccPath === null ? null : await detectEncoderVersion(qsvenccPath),
        vceencc: vceenccPath === null ? null : await detectEncoderVersion(vceenccPath),
      },
      encoders: available,
    },
    '変換の道具',
  );

  /**
   * 設定画面の値（Redisのhash）を読む。
   *
   * @returns 設定の値。なければnull（環境変数の値のまま）
   */
  const readSettings = async () =>
    parseWorkerSettings(await redis.hgetall(redisKeys.workerSettings(workerName)));
  /**
   * 視聴のために動いているトランスコードの数を読む（同じworkerのstreamerが書く）。
   *
   * @returns トランスコードの数。なければ0
   */
  const readTranscodes = async () =>
    parseTranscodeCount(await redis.get(redisKeys.workerTranscodes(workerName)));
  const initial = await readSettings().catch(() => null);
  const settingsAtStart: WorkerSettings = initial ?? {
    encodeBackend: 'auto',
    streamBackend: 'auto',
    softwareFallback: false,
    concurrency: env.MIRUNE_ENCODE_CONCURRENCY,
    windowStart: null,
    windowEnd: null,
  };
  const transcodesAtStart = await readTranscodes().catch(() => 0);
  /**
   * 更新のシグナル（管理コマンド`convert drain`、更新コマンドが置く）を読む。置かれている間は新しい変換を取らない。
   *
   * @returns 置かれているならtrue
   */
  const readDrain = async () => (await redis.exists(redisKeys.convertDrain)) > 0;
  // 起動した時点で置かれていたら、取らずに待つ（入れ替えの途中で、新しいworkerが変換を取り始めないように）
  const drainAtStart = await readDrain().catch(() => false);
  /**
   * 更新のシグナルに対応しているマーカーを書く（drain --waitが、シグナルを知らない古いバージョンのencoderを見分ける）。書けなくても動く。
   *
   * @returns 書き込みの完了を待つPromise
   */
  const markAware = () =>
    redis
      .set(redisKeys.convertDrainAware(workerName), '1', 'EX', CONVERT_DRAIN_AWARE_TTL_SECONDS)
      .catch(() => undefined);
  await markAware();
  /** いまシグナルが置かれているか（processorが、取り下げの理由に使う。throttleの値のコピー） */
  const drainState = { draining: drainAtStart };
  // 起動した時点で視聴中なら、最初から減らした数で始める
  const concurrency = effectiveConcurrency(settingsAtStart.concurrency, transcodesAtStart);
  const semaphore = new PrioritySemaphore(concurrency);
  semaphoreRef = semaphore;

  /** 最後に読めた設定。変換を取るたびに、ここからエンコーダーを選ぶ */
  let currentSettings: WorkerSettings = settingsAtStart;
  const deps = {
    toolchain,
    tsreadex: tsreadexPath,
    registry: queues.registry,
    storageGuard,
    log: log.child({ role: 'encoder' }),
    signal: stopController.signal,
    // GPUを見失って変換が止まったら、workerの立て直しを頼む（変換は失敗と数えず、runConvertが待ちに戻す）
    onGpuLost: (detail: string) => {
      void gpuGuard?.reportLost('convert', detail);
    },
    config: {
      workDir: env.MIRUNE_WORK_DIR,
      logDir: env.MIRUNE_LOG_DIR,
      archiveRoot: env.MIRUNE_ARCHIVE_ROOT,
      ringRoot: env.MIRUNE_RING_ROOT,
      mode: env.MIRUNE_CONVERT_MODE,
      directRead: env.MIRUNE_CONVERT_DIRECT,
      decoder: env.MIRUNE_NVENC_DECODER,
      fullDecodeCheck: env.MIRUNE_FULL_DECODE_CHECK,
    },
    ...(cmSources === null ? {} : { cmSources }),
    // 暗号のまま録られた録画の解き直し。全録の状態ディレクトリが見えるマシン（録画サーバー）でのみ
    ...(env.MIRUNE_MIRAKC_A_DIR === undefined
      ? {}
      : {
          redecode: createRedecoder(env.MIRUNE_MIRAKC_A_DIR, {
            log: log.child({ role: 'encoder', part: 'redecode' }),
          }),
        }),
  };

  /**
   * 変換ジョブの処理関数を作る。convert-urgentはpriority 0で、convertより先に空きをもらう。
   *
   * @param priority - セマフォで空きをもらう順番。小さいほど先
   * @returns BullMQのWorkerに渡す処理関数
   */
  const processor = (priority: number) => async (job: Job<ConvertPayload>, token?: string) => {
    const payload = convertPayloadSchema.parse(job.data);
    const delay = async (reason: string, delayMs: number): Promise<never> => {
      deps.log.warn({ jobId: job.id, mediaId: payload.mediaId, reason, delayMs }, 'あとでやり直す');
      await job.moveToDelayed(Date.now() + delayMs, token);
      throw new DelayedError();
    };

    // 利用者が変換を取り消したら（Redisのシグナル。coordinatorとwebが置く）、このジョブだけを止める。
    // worker全体の停止（stopController）とは別の中断で、止めたあとは失敗にも再試行にもしない
    const cancelKey = redisKeys.convertCancel(payload.mediaId);
    const cancel = new AbortController();
    const cancelRequested = async (): Promise<boolean> => (await redis.exists(cancelKey)) > 0;
    const poll = setInterval(() => {
      cancelRequested()
        .then((requested) => {
          if (requested) cancel.abort();
        })
        .catch(() => undefined);
    }, timings.cancelPollMs ?? CANCEL_POLL_MS);
    /** 使えるエンコーダーがないとき（自動でハードウェアがない、名前で選んだものが使えない）は、始めずに待ちへ戻す */
    const choice = selectEncoder(currentSettings.encodeBackend, available);
    const encoder = choice.ok ? encoders[choice.encoder] : undefined;
    const cancelled = () => {
      deps.log.info(
        { jobId: job.id, mediaId: payload.mediaId, programId: payload.programId },
        '変換を取り消した',
      );
      return { cancelled: true } as const;
    };

    try {
      // 取り消しのシグナルが先に置かれていた（待っている間に取り消された）ら、始めない
      if (await cancelRequested()) return cancelled();
      if (encoder === undefined) {
        return await delay(
          choice.ok || choice.reason === 'unavailable'
            ? '設定したエンコーダーを、このマシンでは使えない'
            : '使えるハードウェアのエンコーダーがない',
          OUT_OF_WINDOW_DELAY_MS,
        );
      }
      const softwareEncoder = encoders.software;
      const jobDeps = {
        ...deps,
        encoder,
        // 切り替えが入のとき、再試行を使い切る最後の試行だけソフトウェアで変換する（番組ごと。設定は変えない）
        ...(currentSettings.softwareFallback === true && softwareEncoder !== undefined
          ? { fallbackEncoder: softwareEncoder }
          : {}),
        signal: AbortSignal.any([stopController.signal, cancel.signal]),
        // workerの停止で中断したときは、コピーが済んだ作業領域を残す（取り消しのときは片づける）
        keepWorkOnAbort: () => stopController.signal.aborted && !cancel.signal.aborted,
      };
      return await semaphore.run(priority, async () => {
        try {
          // 空きを待っている間に取り消された
          if (cancel.signal.aborted) return cancelled();
          return await runConvert(jobDeps, payload, {
            id: job.id ?? String(payload.mediaId),
            attemptsMade: job.attemptsMade,
            maxAttempts: job.opts.attempts,
            // 前の試行の失敗（再試行のときBullMQが残している）。読み取りで止まっていたら、次はNVDECで読む
            previousError: job.failedReason,
            // 直接読みを、元の側の問題でやめたことを、次の試行へ持ち越す（ジョブのデータに書く）
            disableDirect: async (reason: string) => {
              await job.updateData({
                ...job.data,
                directDisabled: reason,
                directDisabledAt: job.attemptsMade,
              });
            },
            // どのマシンの変換かも添える（coordinatorがjobsにコピーし、画面の「処理の状況」に出す）
            updateProgress: (progress) => job.updateProgress({ ...progress, worker: workerName }),
          });
        } catch (error) {
          // 取り消された：外部コマンドは止まり、作業領域はrunConvertが片づけた。失敗として数えず、再試行もしない
          if (cancel.signal.aborted) return cancelled();
          if (error instanceof RetryLater) return await delay(error.message, error.delayMs);
          // 止めるときの中断は、失敗にせず（試行回数を使わず）あとでやり直す
          if (stopController.signal.aborted) return await delay('workerを止めた', STOP_DELAY_MS);
          throw error;
        }
      });
    } catch (error) {
      // 変換する時間帯の外：取る前、または空きを待っている間に時間帯が終わった。試行回数を使わずに戻す。
      // 更新のシグナルが置かれた場合も同じ（取る前に置かれた、または空きを待っている間に置かれた）
      if (error instanceof SemaphoreBlocked) {
        return await delay(
          drainState.draining ? '更新のため変換を止めている' : '変換する時間帯の外',
          OUT_OF_WINDOW_DELAY_MS,
        );
      }
      throw error;
    } finally {
      clearInterval(poll);
    }
  };

  const workerOptions = {
    connection: redis,
    prefix: BULL_PREFIX,
    concurrency,
    // workerの再起動で止まったジョブを、すぐ失敗にしない（既定の1回だと、続けて落ちると変換の失敗になる）
    maxStalledCount: 3,
    // 再試行は1分 → 5分 → 25分（docs/design/skeleton.md §4.3）。BullMQ組み込みでは作れないので自前で持つ
    settings: {
      backoffStrategy: (attemptsMade: number, type?: string) =>
        type === CONVERT_BACKOFF_TYPE
          ? convertBackoffDelayMs(attemptsMade, env.MIRUNE_CONVERT_BACKOFF_BASE_MS)
          : 60_000,
    },
  };
  // 強制終了で残った作業領域（動いている・待っている変換に属さないもの）を、変換を取り始める前に消す
  await sweepConvertWork(
    env.MIRUNE_WORK_DIR,
    [queues.convert, queues.convertUrgent, queues.convertRing],
    log.child({ role: 'encoder' }),
  ).catch((error: unknown) => {
    log.warn({ err: error }, '変換の作業領域を掃除できなかった');
  });
  // convert-urgentも、更新のシグナルが置かれていないと分かってから動かす（置かれて起動したときに、1本も取らないように）
  const urgentWorker = new Worker<ConvertPayload>(
    queueNames.convertUrgent,
    processor(URGENT_PRIORITY),
    { ...workerOptions, autorun: false },
  );
  // convertは、変換する時間帯の中だと分かってから動かす（外で起動したときに、1本も取らないように）
  const normalWorker = new Worker<ConvertPayload>(queueNames.convert, processor(NORMAL_PRIORITY), {
    ...workerOptions,
    autorun: false,
  });
  // 全録から外した局の録画の変換（convert-ring）。リングを直接読むので、リングのディレクトリが見えるマシン（録画サーバーの
  // encoder。一体の構成では同じencoder）だけが聞く。急ぎ（convert-urgent）と同じ扱い：時間帯では止めず、更新のシグナルでは止める。
  // リングのディレクトリがないマシン（変換マシンを追加した構成の追加のencoder）は聞かない
  const ringVisible = await stat(env.MIRUNE_RING_ROOT).then(
    (info) => info.isDirectory(),
    () => false,
  );
  const ringWorker = ringVisible
    ? new Worker<ConvertPayload>(queueNames.convertRing, processor(URGENT_PRIORITY), {
        ...workerOptions,
        autorun: false,
      })
    : null;
  for (const worker of [urgentWorker, normalWorker, ...(ringWorker === null ? [] : [ringWorker])]) {
    worker.on('error', (error) => {
      deps.log.error({ err: error, queue: worker.name }, 'キューの処理でエラー');
    });
    worker.on('failed', (job, error) => {
      deps.log.error({ err: error, queue: worker.name, jobId: job?.id }, '変換のジョブが失敗した');
    });
  }

  const control = (worker: Worker<ConvertPayload>): PausableWorker => ({
    get concurrency() {
      return worker.concurrency;
    },
    set concurrency(value: number) {
      worker.concurrency = value;
    },
    pause: () => worker.pause(true),
    resume: () => worker.resume(),
    start: () => {
      worker.run().catch((error: unknown) => {
        deps.log.error({ err: error, queue: worker.name }, '変換の取り出しが止まった');
      });
    },
  });
  /** 急ぎの変換。convert-urgentと、あればconvert-ring（同じ扱いなので、まとめて動かす・止める） */
  const urgentControl: PausableWorker = {
    get concurrency() {
      return urgentWorker.concurrency;
    },
    set concurrency(value: number) {
      urgentWorker.concurrency = value;
      if (ringWorker !== null) ringWorker.concurrency = value;
    },
    pause: async () => {
      await urgentWorker.pause(true);
      await ringWorker?.pause(true);
    },
    resume: async () => {
      await urgentWorker.resume();
      await ringWorker?.resume();
    },
    start: () => {
      control(urgentWorker).start();
      if (ringWorker !== null) control(ringWorker).start();
    },
  };
  /**
   * 同時数（設定の数 − 視聴のトランスコードの数）と、変換する時間帯（日本時間）を決める。
   * 時間帯の外ではconvertを取らず、convert-urgent（上書きが近い番組と、残した番組）は動かし続ける。
   * 更新のシグナルが置かれている間は、どちらも取らない
   */
  const throttle = new ConvertThrottle({
    semaphore,
    urgent: urgentControl,
    normal: control(normalWorker),
    log: deps.log,
  });
  throttle.setSettings(settingsAtStart);
  throttle.setUnavailable(!selectEncoder(settingsAtStart.encodeBackend, available).ok);
  throttle.setActive(transcodesAtStart);
  throttle.setDraining(drainAtStart);
  await throttle.apply(new Date());
  deps.log.info(
    {
      worker: workerName,
      concurrency,
      configured: settingsAtStart.concurrency,
      viewing: transcodesAtStart,
      windowOpen: throttle.windowOpen,
      draining: throttle.isDraining,
      mode: env.MIRUNE_CONVERT_MODE,
      ringConvert: ringWorker !== null,
      fromSettings: initial !== null,
    },
    '役割を起動した',
  );

  // 視聴の数（短い間隔）と時間帯の境目を見て決め直す。設定画面の値はSETTINGS_REFRESH_MSごとに読み直す
  let lastSettingsAt = Date.now();
  let refreshing = false;
  const refresh = async () => {
    if (refreshing) return;
    refreshing = true;
    try {
      const now = Date.now();
      if (now - lastSettingsAt >= (timings.settingsRefreshMs ?? SETTINGS_REFRESH_MS)) {
        lastSettingsAt = now;
        const next = await readSettings().catch(() => null);
        throttle.setSettings(next);
        if (next !== null) {
          currentSettings = next;
          const unavailable = !selectEncoder(next.encodeBackend, available).ok;
          if (unavailable !== throttle.isUnavailable) {
            if (unavailable) {
              deps.log.warn(
                { encodeBackend: next.encodeBackend, available },
                '設定したエンコーダーを使えないので、変換を取らない',
              );
            }
            throttle.setUnavailable(unavailable);
          }
        }
      }
      // 読めなかったときは、前の数のまま（Redisに届かなければ、BullMQも動けない）
      throttle.setActive(await readTranscodes().catch(() => throttle.transcodes));
      await markAware();
      // シグナルが読めなかったときは、前の状態のまま
      drainState.draining = await readDrain().catch(() => drainState.draining);
      throttle.setDraining(drainState.draining);
      await throttle.apply(new Date());
    } catch (error) {
      deps.log.warn({ err: error }, '変換の同時数と時間帯の確認に失敗した');
    } finally {
      refreshing = false;
    }
  };
  const settingsTimer = setInterval(() => {
    void refresh();
  }, timings.pollMs ?? TRANSCODES_POLL_MS);

  return {
    stop: async () => {
      stopController.abort();
      clearInterval(settingsTimer);
      cmSourceSweeper?.close();
      await Promise.all([
        urgentWorker.close(),
        normalWorker.close(),
        ringWorker?.close(),
        keepCopyWorker.close(),
        exportWorker?.close(),
        cmLogoWorker?.close(),
        cmLogoFrameWorker?.close(),
        cmOriginWorker?.close(),
        cmDetectWorker?.close(),
        captionExtractWorker?.close(),
        storyboardWorker?.close(),
        transcribeRunning.close(),
        telopRunning.close(),
      ]);
      await queues.close();
      await redis.quit().catch(() => undefined);
    },
  };
}
