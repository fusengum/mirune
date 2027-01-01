/**
 * ロールの起動に渡す文脈と、起動したロールの型。
 *
 * @see docs/design/skeleton.md §2
 * @module
 */
import type { Logger } from 'pino';
import type { WorkerEnv } from '@mirune/shared/env';
import type { GpuGuard } from '../gpu';

/** ロールの起動関数に渡す文脈 */
export interface RoleContext {
  /** workerの環境変数 */
  env: WorkerEnv;
  /** workerの名前 */
  workerName: string;
  /** ログの出力先 */
  log: Logger;
  /** GPUを見失ったときの立て直し。GPUを使うworker（NVEncCが見える）だけ。なければ（CPUのworker、試験）何もしない */
  gpuGuard?: GpuGuard | undefined;
}

/** 起動したロール */
export interface RunningRole {
  /** ロールを止める。処理中のものが終わるのを待つ */
  stop: () => Promise<void>;
}
