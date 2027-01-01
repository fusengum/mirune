/**
 * GPUを見失った（コンテナからGPUが見えなくなった）ことの判定と、立て直しの回数の決め。副作用なし。
 *
 * worker（変換、再生、定期の確認）とcoordinator（通知）が同じ決めを使う。
 *
 * 起きること：Dockerのcgroup driverがsystemdのとき、NVIDIA Container Toolkitが起動時に足したGPUのデバイスの許可を、
 * `systemctl daemon-reload`（OSの自動更新、パッケージの導入でも起きる）がsystemd側の管理で書き直して消す。
 * 動いているworkerのコンテナだけが、GPUのデバイスを開けなくなる。ホストのGPUは正常で、コンテナを起こし直すと戻る。
 *
 * @see docs/design/skeleton.md §2.2.1
 * @module
 */

/**
 * GPUが見えないことを示す失敗の文のパターン。NVEncC・ffmpegの標準エラーと、nvidia-smiの出力から拾う。例：
 *   cuInit error:0x64 (CUDA_ERROR_NO_DEVICE)
 *   cu->cuInit(0) failed -> CUDA_ERROR_NO_DEVICE: no CUDA-capable device is detected
 *   Failed to initialize NVML: Unknown Error
 * GPUのデバイスに触れない（デバイスを開けない）ときの行だけを拾う。元の映像が壊れている、ディスクの空きがないなどの
 * ほかの失敗は拾わない（拾うと、本当の失敗を待ちに戻し続ける）。ドライバの更新のあとの不整合
 * （Driver/library version mismatch）のように、コンテナを起こし直しても戻らない原因も、見えない点では同じなので拾う。
 * その場合は立て直しの上限（decideGpuRecovery）で再起動を止め、通知する
 */
const GPU_LOST_PATTERN =
  /CUDA_ERROR_NO_DEVICE|\bcuInit error\b|Failed to initialize NVML|no CUDA-capable device is detected/i;

/**
 * 失敗の文が、GPUを見失ったことによるものか。
 *
 * @param error 失敗の文
 * @returns GPUを見失ったことによるものならtrue
 */
export function isGpuLostFailure(error: string | null | undefined): boolean {
  return error !== null && error !== undefined && GPU_LOST_PATTERN.test(error);
}

/** GPUを見失った変換を、失敗と数えずに待ちに戻すときの待ち（ミリ秒）。workerが立て直す間に空ける */
export const GPU_LOST_RETRY_MS = 3 * 60_000;

/** 立て直し（workerの再起動）の回数の上限。windowMsのあいだにmaxRestarts回まで */
export interface GpuRecoveryPolicy {
  /** 窓の中で再起動してよい回数 */
  maxRestarts: number;
  /** 窓の長さ（ミリ秒） */
  windowMs: number;
}

/**
 * 既定：1時間に3回まで。daemon-reloadは一度起きれば1回の再起動で戻る。続けて起きるのは、ドライバの本当の故障、
 * GPUの脱落、ホストの設定の誤りなどで、コンテナを起こし直しても戻らないので、再起動を繰り返さず通知する
 */
export const DEFAULT_GPU_RECOVERY_POLICY: GpuRecoveryPolicy = {
  maxRestarts: 3,
  windowMs: 60 * 60_000,
};

/** 立て直すかの判断 */
export type GpuRecoveryDecision =
  /** 立て直す。historyは今回を加えた再起動の時刻（UNIXミリ秒）。これを保存してから再起動する */
  | { action: 'restart'; history: number[] }
  /** 上限に達した。再起動せず、通知する。restartsは窓の中の再起動の回数 */
  | { action: 'give_up'; history: number[]; restarts: number };

/**
 * 立て直す（workerを再起動する）か、上限に達したので諦めるかを決める。
 * 窓より古いもの、未来の時刻、数でないものは、履歴から捨てる。
 *
 * @param history 前の再起動の時刻（UNIXミリ秒）
 * @param now 現在時刻（UNIXミリ秒）
 * @param policy 回数の上限
 * @returns 判断と、保存する履歴
 */
export function decideGpuRecovery(
  history: readonly number[],
  now: number,
  policy: GpuRecoveryPolicy = DEFAULT_GPU_RECOVERY_POLICY,
): GpuRecoveryDecision {
  const recent = history.filter(
    (at) => Number.isFinite(at) && at <= now && now - at < policy.windowMs,
  );
  if (recent.length >= policy.maxRestarts) {
    return { action: 'give_up', history: recent, restarts: recent.length };
  }
  return { action: 'restart', history: [...recent, now] };
}

/** 見失ったと気づいた場所。convert：変換、stream：再生、probe：定期の確認。ログと通知の判断に使う */
export type GpuLostSource = 'convert' | 'stream' | 'probe';

/** guard（worker）がRedisの一覧に積み、coordinatorが読んで通知にする出来事 */
export interface GpuAlert {
  /** 出来事の種類。gave_up：立て直しの上限に達し、再起動せずに変換を止めている */
  kind: 'gave_up';
  /** 見失ったworkerの名前（workers.name） */
  worker: string;
  /** 窓の中で再起動した回数 */
  restarts: number;
  /** 窓の長さ（分） */
  windowMinutes: number;
  /** 見失ったと気づいた場所 */
  source: GpuLostSource;
  /** 積んだ時刻（UNIXミリ秒） */
  at: number;
}

/** 上限に達したまま戻らないときに、通知を積み直すまでの最短の間（ミリ秒） */
export const GPU_ALERT_REPEAT_MS = 6 * 60 * 60_000;

/**
 * 積まれた出来事（JSON）を読む。
 *
 * @param text 出来事のJSON
 * @returns 出来事。形が違えばnull
 */
export function parseGpuAlert(text: string): GpuAlert | null {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== 'object' || value === null) return null;
    const v = value as Record<string, unknown>;
    const source = v.source;
    if (
      v.kind !== 'gave_up' ||
      typeof v.worker !== 'string' ||
      v.worker === '' ||
      typeof v.restarts !== 'number' ||
      typeof v.windowMinutes !== 'number' ||
      typeof v.at !== 'number' ||
      (source !== 'convert' && source !== 'stream' && source !== 'probe')
    ) {
      return null;
    }
    return {
      kind: 'gave_up',
      worker: v.worker,
      restarts: v.restarts,
      windowMinutes: v.windowMinutes,
      source,
      at: v.at,
    };
  } catch {
    return null;
  }
}
