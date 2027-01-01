/**
 * GPUを使えない状態が続いているときの通知。
 *
 * workerのguardが、立て直し（再起動）の上限に達したときに、Redisの一覧（`redisKeys.gpuAlerts`）へ出来事を積む。
 * DBにつながないencoderだけのマシンも積めるよう、通知にするのはここ（coordinator）で、healthの確認のたびに取り出す。
 * 同じマシンの通知は30分に1回まで（`raiseNotification`のdedupe）。
 *
 * @see docs/design/skeleton.md §2.2.1
 * @module
 */
import { asc } from 'drizzle-orm';
import { workers } from '@mirune/shared/db';
import { parseGpuAlert, workerLabel } from '@mirune/shared/domain';
import { redisKeys } from '@mirune/shared/queue';
import type { Deps } from './deps';
import { raiseNotification } from './notify';
import { gpuLostMessage } from './notify-messages';

/** 1回に取り出す数の上限。多すぎるときは次の確認で続ける */
const BATCH = 20;

/** {@link importGpuAlerts}の結果 */
export interface GpuAlertSummary {
  /** 取り出した出来事の数（形が違うものを含む） */
  read: number;
  /** 通知を積んだ数 */
  queued: number;
}

/**
 * Redisの一覧からGPUの出来事を取り出し、通知にする。形が違う出来事は捨てる。
 *
 * @param deps - DB、Redis、キュー、ログ
 * @returns 取り出した数と、通知を積んだ数
 */
export async function importGpuAlerts(
  deps: Pick<Deps, 'db' | 'redis' | 'queues' | 'log'>,
): Promise<GpuAlertSummary> {
  const { db, redis, log } = deps;
  const summary: GpuAlertSummary = { read: 0, queued: 0 };
  const lines: string[] = [];
  for (let i = 0; i < BATCH; i += 1) {
    const line = await redis.rpop(redisKeys.gpuAlerts);
    if (line === null) break;
    lines.push(line);
  }
  summary.read = lines.length;
  if (lines.length === 0) return summary;

  // マシンの呼び方は、設定の「変換」の画面と同じ番号の振り方（coordinatorを持たないworkerを並び順に数える）
  const rows = await db.select().from(workers).orderBy(asc(workers.id));
  let remote = 0;
  const labels = new Map<string, string>();
  for (const row of rows) {
    const index = row.roles.includes('coordinator') ? 0 : remote++;
    labels.set(row.name, workerLabel(row, index));
  }

  for (const line of lines) {
    const alert = parseGpuAlert(line);
    if (alert === null) {
      log.warn({ line: line.slice(0, 200) }, 'GPUの通知の出来事の形が違うので捨てた');
      continue;
    }
    const result = await raiseNotification(deps, {
      kind: 'gpu_lost',
      severity: 'error',
      message: gpuLostMessage({
        label: labels.get(alert.worker) ?? 'マシン',
        restarts: alert.restarts,
        windowMinutes: alert.windowMinutes,
      }),
      payload: { worker: alert.worker, restarts: alert.restarts, source: alert.source },
      dedupeKey: `gpu_lost:${alert.worker}`,
    });
    if (result === 'queued') summary.queued += 1;
  }
  return summary;
}
