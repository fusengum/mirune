/**
 * このworkerのGPU guardの組み立てと、履歴・通知を置くRedisの読み書き。
 *
 * GPUを使うworker（NVEncCが見えるイメージ）だけでguardを作る。履歴と通知はRedisに置く
 * （キーは`@mirune/shared/queue`の`redisKeys`）。呼び出すコマンドはnvidia-smi（{@link probeNvidiaGpu}経由）。
 * main.tsが作り、各ロールが見失いを知らせる。
 *
 * @see docs/design/skeleton.md §2.2.1
 * @module
 */
import type { Logger } from 'pino';
import {
  DEFAULT_GPU_RECOVERY_POLICY,
  type GpuAlert,
  type GpuRecoveryPolicy,
} from '@mirune/shared/domain';
import { createRedisConnection, redisKeys } from '@mirune/shared/queue';
import { probeNvidiaGpu } from '../adapters/gpu';
import { resolveTool } from '../adapters/toolchain';
import { GpuGuard, type GpuGuardStore } from './guard';

export { GpuGuard, type GpuGuardStore, type GpuReportResult } from './guard';

/** Redisのうち、履歴と通知に使う部分（テストで差し替える） */
export interface GpuRedis {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string, mode: 'EX', seconds: number) => Promise<unknown>;
  lpush: (key: string, value: string) => Promise<unknown>;
  ltrim: (key: string, start: number, stop: number) => Promise<unknown>;
  expire: (key: string, seconds: number) => Promise<unknown>;
  quit?: () => Promise<unknown>;
}

/** Redisに届かないときに待つ上限（ミリ秒）。BullMQ用の接続は再試行を続けるので、止めないと呼び出しが戻らない */
const REDIS_TIMEOUT_MS = 5_000;
/** 積んだ通知の一覧に残す数 */
const ALERT_LIST_MAX = 100;
/** 積んだ通知の一覧の期限（秒。7日） */
const ALERT_LIST_TTL_SECONDS = 7 * 24 * 3600;

/**
 * Redisの呼び出しに上限の時間を付ける
 *
 * @param promise Redisの呼び出し
 * @param what 何の呼び出しか（超過のエラーの文に使う）
 * @returns promiseの結果
 * @throws 上限の時間で戻らなかったとき
 */
function withTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${what}がRedisから${REDIS_TIMEOUT_MS}ミリ秒で戻らなかった`));
    }, REDIS_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/**
 * 履歴（JSONの数の配列）を読む
 *
 * @param text Redisに保存された文字列。なければnull
 * @returns 再起動した時刻（UNIXミリ秒）の配列。なければ・形が違えば空
 */
export function parseRestarts(text: string | null): number[] {
  if (text === null) return [];
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value)
      ? value.filter((item): item is number => typeof item === 'number')
      : [];
  } catch {
    return [];
  }
}

/**
 * 履歴と通知をRedisに置くstoreを作る。窓より長く残し、窓の外になった履歴は読むときに捨てる
 *
 * @param redis Redisの接続
 * @param workerName workerの名前（履歴のキーに使う）
 * @param policy 立て直しの上限と時間窓
 * @returns GpuGuardに渡すstore
 */
export function createRedisGpuStore(
  redis: GpuRedis,
  workerName: string,
  policy: GpuRecoveryPolicy,
): GpuGuardStore {
  const key = redisKeys.workerGpuRecovery(workerName);
  const ttl = Math.ceil((policy.windowMs * 2) / 1000);
  return {
    loadRestarts: async () => parseRestarts(await withTimeout(redis.get(key), '履歴の読み出し')),
    saveRestarts: async (history) => {
      await withTimeout(redis.set(key, JSON.stringify(history), 'EX', ttl), '履歴の書き込み');
    },
    pushAlert: async (alert: GpuAlert) => {
      await withTimeout(redis.lpush(redisKeys.gpuAlerts, JSON.stringify(alert)), '通知の追加');
      await withTimeout(redis.ltrim(redisKeys.gpuAlerts, 0, ALERT_LIST_MAX - 1), '通知の整理');
      await withTimeout(
        redis.expire(redisKeys.gpuAlerts, ALERT_LIST_TTL_SECONDS),
        '通知の期限の設定',
      );
    },
  };
}

/** {@link createGpuGuard}の引数 */
export interface CreateGpuGuardOptions {
  /** workerの名前 */
  workerName: string;
  /** Redisの接続先 */
  redisUrl: string;
  /** プロセスを終えて起こし直させる。reasonはログ用 */
  requestRestart: (reason: string) => void;
  /** ログの出力先 */
  log: Logger;
  /** 立て直しの上限と時間窓。なければ既定 */
  policy?: GpuRecoveryPolicy;
  /** テストで差し替える */
  redis?: GpuRedis;
  /** 環境変数。なければプロセスの環境変数（試験用） */
  env?: Record<string, string | undefined>;
}

/**
 * このworkerのguardを作る。GPUを使うworker（NVEncCが見えるイメージ）だけで、なければundefined（CPUのworkerは
 * GPUを見失わない）。定期の確認はnvidia-smiがあるときだけ（なければ、変換と再生からの知らせだけ受ける）
 *
 * @param options workerの名前、Redisの接続先、再起動の依頼先
 * @returns guard。GPUを使わないworkerではundefined
 */
export function createGpuGuard(options: CreateGpuGuardOptions): GpuGuard | undefined {
  const env = options.env ?? process.env;
  if (resolveTool('nvencc', env) === null) return undefined;
  const nvidiaSmi = resolveTool('nvidia-smi', env);
  const redis: GpuRedis = options.redis ?? createRedisConnection(options.redisUrl);
  const policy = options.policy ?? DEFAULT_GPU_RECOVERY_POLICY;
  const store = createRedisGpuStore(redis, options.workerName, policy);
  return new GpuGuard({
    workerName: options.workerName,
    store: {
      ...store,
      close: async () => {
        await redis.quit?.().catch(() => undefined);
      },
    },
    requestRestart: options.requestRestart,
    log: options.log,
    policy,
    ...(nvidiaSmi === null ? {} : { probe: () => probeNvidiaGpu(nvidiaSmi) }),
  });
}
