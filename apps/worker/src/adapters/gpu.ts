/**
 * GPUが見えているかの確認（nvidia-smiの薄いアダプタ）。
 *
 * 呼び出す外部コマンド：`nvidia-smi -L`。
 * コンテナの中でnvidia-smiが動かなければ、NVEncCもffmpegのNVENCも動かない。
 *
 * @see docs/design/skeleton.md §2.2.1
 * @module
 */
import { run } from './process/run';

/** GPUの確認の結果 */
export type GpuProbeResult =
  /** GPUが1つ以上見えている */
  | { state: 'ok' }
  /** nvidia-smiは動いたが、GPUが見えない（NVMLの初期化に失敗、時間切れなど）。detailは出力の抜粋 */
  | { state: 'lost'; detail: string }
  /** nvidia-smiを起こせない（入っていない）。GPUの有無は分からないので、何もしない */
  | { state: 'unavailable'; detail: string };

/** 確認1回の上限。GPUが固まっているときにworkerを巻き込まない */
const PROBE_TIMEOUT_MS = 20_000;

/** `nvidia-smi -L`の行：`GPU 0: NVIDIA GeForce GTX 1080 (UUID: GPU-...)` */
const GPU_LINE = /^GPU \d+:/m;

/**
 * 出力を1行にして先頭の300文字に切る
 *
 * @param text 出力の文字列
 * @returns 空白をまとめて切った文字列
 */
const excerpt = (text: string): string => text.trim().replaceAll(/\s+/g, ' ').slice(0, 300);

/**
 * nvidia-smiでGPUの一覧を読めるか。読めれば見えている
 *
 * @param nvidiaSmi nvidia-smiのコマンド（パス）
 * @param options 確認の設定。`timeoutMs`は確認1回の上限（ミリ秒。省略時は20秒）
 * @returns 確認の結果。nvidia-smiを起こせないときも例外にせず`unavailable`で返す
 */
export async function probeNvidiaGpu(
  nvidiaSmi: string,
  options: { timeoutMs?: number } = {},
): Promise<GpuProbeResult> {
  let result;
  try {
    result = await run({
      command: nvidiaSmi,
      args: ['-L'],
      captureStdout: true,
      timeoutMs: options.timeoutMs ?? PROBE_TIMEOUT_MS,
    });
  } catch (error) {
    return { state: 'unavailable', detail: error instanceof Error ? error.message : String(error) };
  }
  if (result.timedOut) return { state: 'lost', detail: 'nvidia-smiが時間内に終わらなかった' };
  if (result.exitCode === 0 && GPU_LINE.test(result.stdout)) return { state: 'ok' };
  // 失敗の理由（Failed to initialize NVML: Unknown Error）は標準出力に出ることも標準エラーに出ることもある
  const detail = excerpt(`${result.stderrTail}\n${result.stdout}`);
  return {
    state: 'lost',
    detail: detail === '' ? `終了コード${result.exitCode}` : detail,
  };
}
