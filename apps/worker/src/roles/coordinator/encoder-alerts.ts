/**
 * 変換のエンコーダーの通知。
 *
 * - 使えるエンコーダーがない：変換の「自動」でGPUが見つからない、または設定したエンコーダーがそのマシンで使えない。
 *   encoderは変換を取らずに待つので、番組が黙って溜まらないよう、healthの確認のたびに見て通知する（同じマシンは30分に1回まで）
 * - ソフトウェアへの切り替えが続いた：直近の変換が続けてソフトウェアへの切り替えだった
 *
 * 呼び出す側は、coordinatorのhealthの確認と、変換が終わった直後の処理。通知は`raiseNotification`でnotifyキューに積む。
 *
 * @see docs/design/encoders.md §5.2
 * @see docs/design/encoders.md §5.3
 * @module
 */
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { jobs, workers } from '@mirune/shared/db';
import { parseCapableEncoders, workerLabel } from '@mirune/shared/domain';
import { selectEncoder } from '../../adapters/encoders/select';
import type { Deps } from './deps';
import { raiseNotification } from './notify';
import { encoderUnavailableMessage, softwareFallbackMessage } from './notify-messages';

/** 切り替えが何件続いたら通知するか */
export const SOFTWARE_FALLBACK_STREAK = 3;

/**
 * `workers.capabilities`に`encoders`を書いた変換マシンのうち、設定のエンコーダーを使えないものを通知する。
 *
 * @param deps - DB、Redis、キュー、ログ
 * @returns 出した通知の数
 */
export async function checkEncoderAvailability(
  deps: Pick<Deps, 'db' | 'redis' | 'queues' | 'log'>,
): Promise<number> {
  const rows = await deps.db.select().from(workers).orderBy(asc(workers.id));
  // マシンの呼び方は、設定の「変換」の画面と同じ番号の振り方（coordinatorを持たないworkerを並び順に数える）
  let remote = 0;
  let queued = 0;
  for (const row of rows) {
    const index = row.roles.includes('coordinator') ? 0 : remote++;
    if (!row.roles.includes('encoder')) continue;
    // 古いバージョンが書いた行にはencodersがない。分からないものは通知しない
    const available = parseCapableEncoders(row.capabilities);
    if (available === null) continue;
    const choice = selectEncoder(row.encodeBackend, available);
    if (choice.ok) continue;
    const result = await raiseNotification(deps, {
      kind: 'encoder_unavailable',
      severity: 'error',
      message: encoderUnavailableMessage({ label: workerLabel(row, index), reason: choice.reason }),
      payload: { worker: row.name, encodeBackend: row.encodeBackend, available },
      dedupeKey: `encoder_unavailable:${row.name}`,
    });
    if (result === 'queued') queued += 1;
  }
  return queued;
}

/**
 * 変換が終わった直後に呼ぶ。直近の変換がすべてソフトウェアへの切り替えなら通知する。
 *
 * @param deps - DB、Redis、キュー、ログ
 * @returns 通知を積んだら`true`
 */
export async function checkSoftwareFallbackStreak(
  deps: Pick<Deps, 'db' | 'redis' | 'queues' | 'log'>,
): Promise<boolean> {
  const recent = await deps.db
    .select({ fallback: sql<string | null>`${jobs.metrics} ->> 'softwareFallback'` })
    .from(jobs)
    .where(and(eq(jobs.kind, 'convert'), eq(jobs.state, 'completed')))
    .orderBy(desc(jobs.finishedAt))
    .limit(SOFTWARE_FALLBACK_STREAK);
  if (recent.length < SOFTWARE_FALLBACK_STREAK || recent.some((row) => row.fallback !== 'true')) {
    return false;
  }
  const result = await raiseNotification(deps, {
    kind: 'software_fallback',
    severity: 'warning',
    message: softwareFallbackMessage({ count: recent.length }),
    payload: { count: recent.length },
    dedupeKey: 'software_fallback',
  });
  return result === 'queued';
}
