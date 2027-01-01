/**
 * streamerロール。視聴のためのセッション、DRのダウンロード、キャプチャをwebから受けて処理する。
 *
 * webから依頼を受けてffmpegでfMP4のHLSを作り、セグメントはwebと共有するMIRUNE_HLS_DIRに置く。
 * DBにはつながない。Redisは、画面で選んだエンコーダーの読み出しと、変換しているセッション数の書き込みのみに使う
 * （キュー（BullMQ）は使わない）。依頼の受け口は内側のHTTPの口（server.ts）。
 * 変換版の再生と放送画質の再生（録画中の番組の始めから再生を含む）を扱う。
 * GPUを見失ったときは、{@link RoleContext}の`gpuGuard`に知らせる。
 *
 * @see docs/design/skeleton.md §4.6
 * @see docs/design/playback.md
 * @module
 */
import { accessSync, constants, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { isGpuLostFailure } from '@mirune/shared/domain';
import { createRedisConnection } from '@mirune/shared/queue';
import { type StreamEncoder, cudaCacheEnv, warmUpArgs } from '../../adapters/ffmpeg/transcode';
import { run } from '../../adapters/process/run';
import { resolveTool } from '../../adapters/toolchain';
import type { RoleContext, RunningRole } from '../types';
import { createCaptureService } from './capture';
import { createDownloadService } from './download';
import { findRenderNode } from '../../adapters/encoders/render-node';
import { readStreamBackend, resolveStreamEncoder } from './encoder-choice';
import { createStreamerServer } from './server';
import { SessionManager } from './sessions';
import { createSessionStarter, isHeavyRequest } from './starter';
import { type TranscodeReporter, createTranscodeReporter } from './transcode-report';

export { createStreamerServer } from './server';
export { DownloadGate, createDownloadService, streamRecordRange } from './download';
export {
  type HlsProcess,
  type SessionStarter,
  type StartedSession,
  SessionManager,
  StreamerFailure,
} from './sessions';
import { timeshiftClient } from '../../adapters/timeshift-client';
export { createSessionStarter, isHeavyRequest } from './starter';
export { detectEncoder, resolveStreamEncoder } from './encoder-choice';

/** 掃除の間隔 */
const SWEEP_MS = 10_000;

/** 設定画面で選んだ再生用のエンコーダーを読み直す間隔（encoderの設定の読み直しと同じ1分） */
const ENCODER_REFRESH_MS = 60_000;

/**
 * CUDAのフィルターとNVENCを1回通して、JITキャッシュを作る。失敗しても再生には影響しない（ログのみ）
 *
 * @param ffmpeg ffmpegのパス
 * @param cacheDir JITキャッシュのディレクトリ
 * @param log ログの出力先
 * @param onGpuLost GPUを見失ったと分かったときに呼ぶ関数
 */
async function warmUpGpu(
  ffmpeg: string,
  cacheDir: string,
  log: RoleContext['log'],
  onGpuLost: (detail: string) => void,
): Promise<void> {
  const startedAt = performance.now();
  try {
    const result = await run({
      command: ffmpeg,
      args: warmUpArgs(),
      env: cudaCacheEnv(cacheDir),
      timeoutMs: 120_000,
    });
    const elapsedMs = Math.round(performance.now() - startedAt);
    if (result.exitCode === 0) log.info({ elapsedMs, cacheDir }, 'GPUのウォームアップを済ませた');
    else {
      log.warn(
        { elapsedMs, stderr: result.stderrTail.slice(-600) },
        'GPUのウォームアップに失敗した',
      );
      if (isGpuLostFailure(result.stderrTail)) onGpuLost(result.stderrTail.slice(-300));
    }
  } catch (error) {
    log.warn({ err: error }, 'GPUのウォームアップを実行できなかった');
  }
}

/**
 * streamerロールを起動する。ffmpegが見つからない、再生用のディレクトリに書けない、口を開けないときは、
 * streamerを起動せず（ログに残して）何もしないロールを返す
 *
 * @param context 環境変数、workerの名前、ログ、GPU guard
 * @returns 起動したロール。`stop`で口を閉じ、セッションを終える
 */
export async function startStreamer({
  env,
  workerName,
  log,
  gpuGuard,
}: RoleContext): Promise<RunningRole> {
  const streamerLog = log.child({ role: 'streamer' });
  const noop: RunningRole = { stop: () => Promise.resolve() };

  const ffmpeg = resolveTool('ffmpeg', {
    PATH: process.env.PATH,
    ...(env.MIRUNE_BIN_FFMPEG === undefined ? {} : { MIRUNE_BIN_FFMPEG: env.MIRUNE_BIN_FFMPEG }),
  });
  if (ffmpeg === null) {
    streamerLog.error('ffmpegが見つからないので、streamerを起動しない');
    return noop;
  }
  try {
    mkdirSync(env.MIRUNE_HLS_DIR, { recursive: true });
    accessSync(env.MIRUNE_HLS_DIR, constants.W_OK);
  } catch (error) {
    streamerLog.error(
      { err: error, dir: env.MIRUNE_HLS_DIR },
      '再生用の置き場に書けないので、streamerを起動しない',
    );
    return noop;
  }

  // 設定画面の「再生のための映像の変換に使うエンコーダー」はRedisのhashで受け取る（encoderと同じ受け渡し）。
  // 読めなければ自動（環境変数と、見えているGPUから決める）。変更は1分以内に読み直し、次に始める再生から使う
  const redis = createRedisConnection(env.REDIS_URL);
  const readBackend = () => readStreamBackend(redis, workerName).catch(() => 'auto' as const);
  const chooseEncoder = async () =>
    resolveStreamEncoder(ffmpeg, await readBackend(), env.MIRUNE_STREAMER_ENCODER);
  const current: { encoder: StreamEncoder; cudaCacheDir: string | undefined } = {
    encoder: await chooseEncoder(),
    cudaCacheDir: undefined,
  };
  streamerLog.info(
    {
      encoder: current.encoder,
      setting: env.MIRUNE_STREAMER_ENCODER,
      hevc: env.MIRUNE_STREAMER_HEVC,
    },
    '再生の変換の方式',
  );
  if (env.MIRAKC_A_URL === undefined) {
    streamerLog.warn('MIRAKC_A_URLがないので、放送画質の再生はできない');
  }
  const tsreadex = resolveTool('tsreadex');
  if (tsreadex === null) {
    streamerLog.warn('tsreadexが見つからないので、放送画質の記録をそのままffmpegに流す');
  }
  // GPUを見失ったと分かったら、workerの立て直しを頼む（再生は失敗のまま。利用者がもう一度開く）
  const onGpuLost = (detail: string) => {
    void gpuGuard?.reportLost('stream', detail);
  };
  // NVENCのffmpegのCUDAのフィルターは、プロセスごとにJITコンパイルされる。結果を使い回せるディレクトリを渡し、
  // NVENCを使うことになったとき（起動時と、設定画面で切り替えたとき）にコンパイルを済ませておく
  // （最初の再生が数秒待たされないように）
  const prepareCuda = () => {
    if (current.encoder !== 'nvenc' || current.cudaCacheDir !== undefined) return;
    const dir = env.MIRUNE_CUDA_CACHE_DIR ?? join(env.MIRUNE_WORK_DIR, 'cuda-cache');
    try {
      mkdirSync(dir, { recursive: true });
      accessSync(dir, constants.W_OK);
      current.cudaCacheDir = dir;
      void warmUpGpu(ffmpeg, dir, streamerLog, onGpuLost);
    } catch (error) {
      streamerLog.warn({ err: error, dir }, 'CUDAのキャッシュの置き場に書けない');
    }
  };
  prepareCuda();
  // 映像を変換しているセッションの数をRedisに書く（同じworkerのencoderが、変換の同時数を減らすのに読む）。
  // 口を開けてから作る（開けなければstreamerごと起動しないので、数も要らない）
  const reporter: { current: TranscodeReporter | null } = { current: null };
  const manager = new SessionManager({
    hlsDir: env.MIRUNE_HLS_DIR,
    maxSessions: env.MIRUNE_STREAMER_MAX_SESSIONS,
    isHeavy: isHeavyRequest,
    // GPUで変換するなら、ほかの再生と同じ数まで
    get maxHeavySessions() {
      return current.encoder === 'software' ? 1 : env.MIRUNE_STREAMER_MAX_SESSIONS;
    },
    idleMs: env.MIRUNE_STREAMER_IDLE_SECONDS * 1000,
    start: createSessionStarter({
      ffmpeg,
      tsreadex,
      // 再生を始めるたびに読む（設定画面での切り替えを、次の再生から反映する）
      get encoder() {
        return current.encoder;
      },
      // CPU（libx265）のHEVCの変換は実時間に追いつかないことが多いので、端末が再生できてもH.264にする
      get hevcEnabled() {
        return env.MIRUNE_STREAMER_HEVC && current.encoder !== 'software';
      },
      vaapiDevice: findRenderNode(env.MIRUNE_RENDER_NODE),
      get cudaCacheDir() {
        return current.cudaCacheDir;
      },
      archiveRoot: env.MIRUNE_ARCHIVE_ROOT,
      ringRoot: env.MIRUNE_RING_ROOT,
      mirakc:
        env.MIRAKC_A_URL === undefined
          ? null
          : timeshiftClient(env.MIRAKC_A_URL, env.MIRUNE_MIRAKC_A_DIR),
      log: streamerLog,
    }),
    log: streamerLog,
    onTranscodingChange: (count) => {
      reporter.current?.publish(count);
    },
    onProcessFailed: (message) => {
      if (isGpuLostFailure(message)) onGpuLost(message.slice(-300));
    },
  });
  const removed = await manager.removeStale();
  if (removed > 0) streamerLog.info({ removed }, '前の起動で残った再生の断片を消した');

  const mirakc =
    env.MIRAKC_A_URL === undefined
      ? null
      : timeshiftClient(env.MIRAKC_A_URL, env.MIRUNE_MIRAKC_A_DIR);
  const downloads = createDownloadService({
    archiveRoot: env.MIRUNE_ARCHIVE_ROOT,
    ringRoot: env.MIRUNE_RING_ROOT,
    mirakc,
    maxConcurrent: env.MIRUNE_DOWNLOAD_MAX_CONCURRENT,
    log: streamerLog,
  });
  const captures = createCaptureService({
    ffmpeg,
    archiveRoot: env.MIRUNE_ARCHIVE_ROOT,
    ringRoot: env.MIRUNE_RING_ROOT,
    mirakc,
    log: streamerLog.child({ part: 'capture' }),
  });
  const server: Server = createStreamerServer(manager, streamerLog, downloads, captures);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(env.MIRUNE_STREAMER_PORT, env.MIRUNE_STREAMER_HOST, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    streamerLog.error(
      { err: error, host: env.MIRUNE_STREAMER_HOST, port: env.MIRUNE_STREAMER_PORT },
      'streamerの口を開けないので、streamerを起動しない',
    );
    await redis.quit().catch(() => undefined);
    return noop;
  }
  const address = server.address();
  streamerLog.info(
    {
      address,
      hlsDir: env.MIRUNE_HLS_DIR,
      maxSessions: env.MIRUNE_STREAMER_MAX_SESSIONS,
      idleSeconds: env.MIRUNE_STREAMER_IDLE_SECONDS,
      maxDownloads: env.MIRUNE_DOWNLOAD_MAX_CONCURRENT,
    },
    '役割を起動した',
  );

  reporter.current = createTranscodeReporter({
    store: redis,
    workerName,
    count: () => manager.transcodingCount,
    log: streamerLog,
  });

  const encoderRefresher = setInterval(() => {
    chooseEncoder()
      .then((next) => {
        if (next === current.encoder) return;
        streamerLog.info(
          { from: current.encoder, to: next },
          '設定画面の変更に合わせて、再生の変換の方式を切り替えた',
        );
        current.encoder = next;
        prepareCuda();
      })
      .catch((error: unknown) => {
        streamerLog.warn({ err: error }, '再生の変換の方式を読み直せなかった');
      });
  }, ENCODER_REFRESH_MS);

  const sweeper = setInterval(() => {
    manager.sweep().catch((error: unknown) => {
      streamerLog.error({ err: error }, '放置された再生の片づけに失敗した');
    });
  }, SWEEP_MS);

  return {
    stop: async () => {
      clearInterval(sweeper);
      clearInterval(encoderRefresher);
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      });
      await manager.stopAll();
      await reporter.current?.stop();
      await redis.quit().catch(() => undefined);
      streamerLog.info('役割を止めた');
    },
  };
}
