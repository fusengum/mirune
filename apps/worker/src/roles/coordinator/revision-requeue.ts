/**
 * 設定の反映（mirakc-configキュー）の積み損ねを積み直す。
 *
 * 反映待ち（pending）の版のうち、反映のジョブがキューにないものを積み直す。
 * 積むのは`mirakcConfigPayloadSchema`（`@mirune/shared/queue`）のペイロードで、通常は設定を保存する側（web）が積む。
 * 版の作成はDBに書いたあとにキューへ積むので、積めなかった（Redisの不調、積む前にworkerが止まった）版は、
 * 利用者が別の保存をするまで反映されない。終わったジョブはすぐ消える設定なので、「pendingでジョブがない」は
 * 積み損ねたものと見てよい。同じジョブIDは重ねて積めないので、保存と同時に呼んでも二重にならず、何度呼んでも結果は同じ（冪等）。
 * 積み直せなかった版は数えて返し、次の呼び出しでもう一度試す。
 *
 * @see docs/design/settings.md §4
 * @module
 */
import { configRevisions } from '@mirune/shared/db';
import { jobIds } from '@mirune/shared/queue';
import { eq } from 'drizzle-orm';
import type { Deps } from './deps';

/**
 * pendingの版のうちジョブがないものを、遅延つきで積み直す。
 *
 * @param deps coordinatorの依存（DB、キュー、ログ、現在時刻）
 * @returns 積み直した数と、積み直せなかった数（呼び出し側が失敗として扱う）
 */
export async function requeueLostRevisions(
  deps: Deps,
): Promise<{ requeued: number; failed: number }> {
  const { db, queues, log, now } = deps;
  const rows = await db
    .select({ id: configRevisions.id, scheduledAt: configRevisions.scheduledAt })
    .from(configRevisions)
    .where(eq(configRevisions.status, 'pending'));
  let requeued = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const job = await queues.mirakcConfig.getJob(jobIds.mirakcConfig(row.id));
      if (job !== undefined) continue;
      const delay = Math.max(0, (row.scheduledAt?.getTime() ?? 0) - now().getTime());
      await queues.mirakcConfig.add(
        'mirakc-config',
        { revisionId: row.id },
        { jobId: jobIds.mirakcConfig(row.id), delay },
      );
      requeued += 1;
      log.warn({ revisionId: row.id }, '積み損ねていた設定の反映を積み直した');
    } catch (error) {
      failed += 1;
      log.error({ err: error, revisionId: row.id }, '設定の反映を積み直せなかった');
    }
  }
  return { requeued, failed };
}
