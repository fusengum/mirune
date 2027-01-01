/**
 * 変換の作業領域（MIRUNE_WORK_DIR/<mediaId>/）の掃除。
 *
 * workerを強制終了すると、in.fifo・out.ts・head.ts・途中のsrc.tsが残り、やり直されない番組の分は片づかない。
 * workerの起動時に、動いている・待っている変換のどれにも属さないものを消す。
 * 数字だけの名前のディレクトリだけが対象で、ほかの処理の作業領域（cm-source、cm-detect-*、telop、transcribe、
 * cuda-cache）は消さない。直接読みのFIFO（一時ディレクトリのmirune-<mediaId>-<pid>.fifo）も消す。
 * 変換のキューを取り始める前に呼ぶので、残っているものはすべて前のプロセスの分である。
 *
 * @see docs/design/convert-direct.md §3.3
 * @module
 */
import { readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Queue } from 'bullmq';
import type { Logger } from 'pino';
import type { ConvertPayload } from '@mirune/shared/queue';

const isConvertFifoName = (name: string): boolean => /^mirune-\d+-\d+\.fifo$/.test(name);

/**
 * 前のプロセスが残した変換のFIFOを消す。
 *
 * @param dir FIFOのあるディレクトリ
 * @param log 消した数を出すログ
 */
async function sweepConvertFifos(dir: string, log: Logger): Promise<void> {
  const names = (await readdir(dir).catch(() => [] as string[])).filter(isConvertFifoName);
  for (const name of names) await rm(join(dir, name), { force: true });
  if (names.length > 0) log.info({ count: names.length }, '前のプロセスが残した変換のFIFOを消した');
}

const PENDING_STATES = ['active', 'waiting', 'delayed', 'prioritized', 'waiting-children'] as const;

/**
 * 変換の作業領域の名前（mediaId）か。
 *
 * @param name ディレクトリの名前
 * @returns 数字だけならtrue
 */
export const isConvertWorkName = (name: string): boolean => /^\d+$/.test(name);

/**
 * 属さない作業領域を消す。キューを読めなかったときは、何も消さない（属するか分からないため）。
 *
 * @param workDir 作業領域の親（MIRUNE_WORK_DIR）
 * @param queues 変換のキュー（待っている・動いているジョブの読み取りに使う）
 * @param log 消した数と、キューを読めなかった警告を出すログ
 * @param fifoDir 直接読みのFIFOのあるディレクトリ。既定は一時ディレクトリ
 * @returns 消した作業領域の名前（mediaId）
 */
export async function sweepConvertWork(
  workDir: string,
  queues: readonly Pick<Queue<ConvertPayload>, 'getJobs'>[],
  log: Logger,
  fifoDir: string = tmpdir(),
): Promise<string[]> {
  await sweepConvertFifos(fifoDir, log);
  const names = (await readdir(workDir).catch(() => [] as string[])).filter(isConvertWorkName);
  if (names.length === 0) return [];
  const pending = new Set<string>();
  try {
    for (const queue of queues) {
      for (const job of await queue.getJobs([...PENDING_STATES])) {
        pending.add(String(job.data.mediaId));
      }
    }
  } catch (error) {
    log.warn({ err: error }, '変換のキューを読めないので、作業領域の掃除をしない');
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    if (pending.has(name)) continue;
    await rm(join(workDir, name), { recursive: true, force: true });
    removed.push(name);
  }
  if (removed.length > 0) {
    log.info({ count: removed.length }, '動いている・待っている変換のない作業領域を消した');
  }
  return removed;
}
