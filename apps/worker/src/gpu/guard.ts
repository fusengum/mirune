/**
 * GPUの見失いからの立て直し。
 *
 * 変換、再生、定期の確認が「GPUが見えない」と気づいたら、workerのプロセスを終えて、composeの
 * `restart: unless-stopped`にコンテナごと起こし直させる（起こし直すとGPUのデバイスの許可が付け直される）。
 * 繰り返し起きるとき（ドライバの故障など）に再起動を続けないよう、時間窓の中の回数に上限を置く。上限に達したら
 * 再起動をやめ、通知を積み（coordinatorが送る）、変換は待ちに戻したまま、時間窓が過ぎるのを待って立て直しを試す。
 * 履歴と通知はRedisに置く（{@link GpuGuardStore}）。
 *
 * @see docs/design/skeleton.md §2.2.1
 * @module
 */
import type { Logger } from 'pino';
import {
  DEFAULT_GPU_RECOVERY_POLICY,
  GPU_ALERT_REPEAT_MS,
  type GpuAlert,
  type GpuLostSource,
  type GpuRecoveryPolicy,
  decideGpuRecovery,
} from '@mirune/shared/domain';
import type { GpuProbeResult } from '../adapters/gpu';

/** 立て直しの履歴と通知の置き場（Redis）。テストでは差し替える */
export interface GpuGuardStore {
  /** 再起動した時刻（UNIXミリ秒）。なければ空 */
  loadRestarts: () => Promise<number[]>;
  /** 再起動した時刻の履歴（UNIXミリ秒）を保存する */
  saveRestarts: (history: number[]) => Promise<void>;
  /** 通知の元になる出来事を積む（coordinatorが取り出す） */
  pushAlert: (alert: GpuAlert) => Promise<void>;
  /** 接続を閉じる */
  close?: () => Promise<void>;
}

/** {@link GpuGuard.reportLost}の結果 */
export type GpuReportResult =
  /** 再起動を頼んだ */
  | 'restart'
  /** 上限に達したので再起動しない */
  | 'give_up'
  /** 立て直しの最中、または止めている最中なので何もしない */
  | 'ignored'
  /** 履歴を読み書きできなかったので、再起動しない（Redisが使えないと再起動を数えられず、繰り返しうる） */
  | 'store_error';

/** guardの状態。立て直しの最中か、上限に達して諦めたか */
export type GpuGuardState = 'ok' | 'recovering' | 'gave_up';

/** {@link GpuGuard}の引数 */
export interface GpuGuardOptions {
  /** workerの名前（通知に載せる） */
  workerName: string;
  /** 履歴と通知の置き場 */
  store: GpuGuardStore;
  /** プロセスを終えて、起こし直させる。reasonはログ用 */
  requestRestart: (reason: string) => void;
  /** ログの出力先 */
  log: Logger;
  /** 定期の確認。なければ定期の確認はしない（nvidia-smiがないとき）。変換と再生からの知らせだけ受ける */
  probe?: () => Promise<GpuProbeResult>;
  /** 立て直しの上限と時間窓。なければ既定 */
  policy?: GpuRecoveryPolicy;
  /** 現在時刻（UNIXミリ秒）を返す関数（試験用） */
  now?: () => number;
  /** 定期の確認の間隔（ミリ秒） */
  probeIntervalMs?: number;
  /** 最初の確認までの間（ミリ秒） */
  probeFirstDelayMs?: number;
  /** 定期の確認が続けて失敗したら見失ったとみなす回数（一度の失敗＝nvidia-smiの一時的な不調では動かさない） */
  probeFailuresToAct?: number;
}

/** 定期の確認の既定の間隔（ミリ秒） */
const DEFAULT_PROBE_INTERVAL_MS = 60_000;
const DEFAULT_PROBE_FIRST_DELAY_MS = 10_000;
const DEFAULT_PROBE_FAILURES = 2;

/** GPUを見失ったときに、workerの再起動か通知を決めるguard。GPUを使うworkerごとに1つ作る */
export class GpuGuard {
  private current: GpuGuardState = 'ok';
  private stopped = false;
  private deciding = false;
  private timer: NodeJS.Timeout | undefined;
  private consecutiveFailures = 0;
  private lastAlertAt: number | null = null;
  private readonly policy: GpuRecoveryPolicy;
  private readonly now: () => number;
  private readonly log: Logger;

  /**
   * @param options 履歴の置き場、再起動の依頼先、定期の確認の設定
   */
  constructor(private readonly options: GpuGuardOptions) {
    this.policy = options.policy ?? DEFAULT_GPU_RECOVERY_POLICY;
    this.now = options.now ?? Date.now;
    this.log = options.log.child({ area: 'gpu-guard' });
  }

  /**
   * いまの状態
   *
   * @returns guardの状態
   */
  get state(): GpuGuardState {
    return this.current;
  }

  /**
   * GPUを見失ったと知らせる（変換の失敗の文、再生のffmpegの失敗、定期の確認から）。
   * 上限に達していなければ再起動を頼み、達していれば通知を積む。複数の場所から続けて呼ばれてもよい
   *
   * @param source 見失いに気づいた場所
   * @param detail ログに出す詳細
   * @returns 再起動を頼んだか、諦めたか、何もしなかったか
   */
  async reportLost(source: GpuLostSource, detail: string): Promise<GpuReportResult> {
    if (this.stopped || this.current === 'recovering' || this.deciding) return 'ignored';
    this.deciding = true;
    try {
      const now = this.now();
      let history: number[];
      try {
        history = await this.options.store.loadRestarts();
      } catch (error) {
        this.log.error({ err: error, source }, 'GPUの立て直しの履歴を読めないので、再起動しない');
        return 'store_error';
      }
      const decision = decideGpuRecovery(history, now, this.policy);
      if (decision.action === 'give_up') {
        this.log.error(
          { source, detail, restarts: decision.restarts },
          'GPUを見失ったが、立て直しの上限に達しているので再起動しない',
        );
        this.current = 'gave_up';
        await this.alert(source, decision.restarts, now);
        return 'give_up';
      }
      try {
        await this.options.store.saveRestarts(decision.history);
      } catch (error) {
        this.log.error({ err: error, source }, 'GPUの立て直しの履歴を書けないので、再起動しない');
        return 'store_error';
      }
      this.current = 'recovering';
      this.log.warn(
        { source, detail, restarts: decision.history.length, max: this.policy.maxRestarts },
        'GPUを見失ったので、workerを再起動して立て直す',
      );
      this.options.requestRestart(`GPUを見失った（${source}）`);
      return 'restart';
    } finally {
      this.deciding = false;
    }
  }

  /**
   * 上限に達したままの通知を積む。最初と、GPU_ALERT_REPEAT_MSごとに積む
   *
   * @param source 見失いに気づいた場所
   * @param restarts 時間窓の中の再起動の回数
   * @param now 現在時刻（UNIXミリ秒）
   */
  private async alert(source: GpuLostSource, restarts: number, now: number): Promise<void> {
    if (this.lastAlertAt !== null && now - this.lastAlertAt < GPU_ALERT_REPEAT_MS) return;
    this.lastAlertAt = now;
    try {
      await this.options.store.pushAlert({
        kind: 'gave_up',
        worker: this.options.workerName,
        restarts,
        windowMinutes: Math.round(this.policy.windowMs / 60_000),
        source,
        at: now,
      });
    } catch (error) {
      // 積めなかったら次の機会に積み直す
      this.lastAlertAt = null;
      this.log.error({ err: error }, 'GPUを使えない通知を積めなかった');
    }
  }

  /** 定期の確認を1回行う。続けて失敗の回数に達したら見失ったとみなす。見えるようになったら上限の状態を解く */
  async checkOnce(): Promise<void> {
    const { probe } = this.options;
    if (probe === undefined || this.stopped) return;
    const result = await probe();
    if (result.state === 'ok') {
      this.consecutiveFailures = 0;
      if (this.current === 'gave_up') {
        this.current = 'ok';
        this.lastAlertAt = null;
        this.log.info('GPUが見えるようになった');
      }
      return;
    }
    if (result.state === 'unavailable') {
      this.log.warn(
        { detail: result.detail },
        'nvidia-smiを起こせないので、GPUの定期の確認をやめる',
      );
      this.stopTimer();
      return;
    }
    this.consecutiveFailures += 1;
    this.log.warn(
      { detail: result.detail, consecutive: this.consecutiveFailures },
      'GPUの確認に失敗した',
    );
    if (this.consecutiveFailures >= (this.options.probeFailuresToAct ?? DEFAULT_PROBE_FAILURES)) {
      await this.reportLost('probe', result.detail);
    }
  }

  /** 定期の確認を始める */
  start(): void {
    if (this.options.probe === undefined || this.stopped || this.timer !== undefined) return;
    const interval = this.options.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS;
    const schedule = (delay: number) => {
      this.timer = setTimeout(() => {
        this.checkOnce()
          .catch((error: unknown) => {
            this.log.warn({ err: error }, 'GPUの確認でエラー');
          })
          .finally(() => {
            if (!this.stopped && this.timer !== undefined) schedule(interval);
          });
      }, delay);
      this.timer.unref();
    };
    schedule(this.options.probeFirstDelayMs ?? DEFAULT_PROBE_FIRST_DELAY_MS);
  }

  private stopTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** 止める。以後の知らせは受けない（workerの停止の途中で、再起動を数えないため） */
  stop(): void {
    this.stopped = true;
    this.stopTimer();
  }

  /** 履歴の置き場の接続を閉じる。役割がすべて止まったあとに呼ぶ */
  async close(): Promise<void> {
    await this.options.store.close?.();
  }
}
