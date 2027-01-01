/**
 * テロップの読み取りの状況のRedisの値。encoderが`redisKeys.workerTelop`に書き、coordinatorと管理コマンドとwebが読む。
 * 値の形はここに置いて、読み手と書き手で揃える。
 *
 * @see docs/design/transcript-search.md §8.3
 * @module
 */
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { redisKeys } from './names';
import { asrStates } from './transcript-status';

/** 1台のencoderのテロップの読み取りの状態のスキーマ（期限60秒で書き直す） */
export const telopStatusSchema = z.object({
  /** asrの`/healthz`のocrの状態から（文字起こしと同じ語） */
  state: z.enum(asrStates),
  /** cuda・cpu。つながっていないときはnull */
  provider: z.string().nullable().default(null),
  /** OCRのファイルの取得の失敗の種類（network・space・checksumなど。`state = error`のとき）。なければnull */
  error: z.string().nullable().default(null),
  /** 今の止める理由（なければnull） */
  blocked: z.string().nullable().default(null),
  /** 読み取り中の録画と進み。読んでいなければnull */
  current: z
    .object({
      recordingId: z.number().int(),
      doneMs: z.number().nonnegative(),
      totalMs: z.number().nonnegative(),
    })
    .nullable()
    .default(null),
  /** 書いた時刻（UNIXミリ秒） */
  at: z.number().default(0),
});
/** 1台のencoderのテロップの読み取りの状態 */
export type TelopWorkerStatus = z.infer<typeof telopStatusSchema>;

/** 待っている録画の数のキー（`redisKeys.telopsBacklog`）の期限（秒） */
export const TELOPS_BACKLOG_TTL_SECONDS = 15 * 60;

/** 待っている録画の数（`redisKeys.telopsBacklog`の値）のスキーマ。atは書いた時刻（UNIXミリ秒） */
export const telopBacklogSchema = z.object({
  count: z.number().int().nonnegative(),
  at: z.number(),
});

/**
 * 生きているencoderのテロップの読み取りの状態（マシンの名前つき）を、Redisから集める。読めない値は捨てる。
 *
 * @param redis Redisの接続（`scan`と`get`を使う）
 * @returns マシンの名前と状態の一覧（名前順）
 */
export async function readTelopStatuses(
  redis: Pick<Redis, 'scan' | 'get'>,
): Promise<{ worker: string; status: TelopWorkerStatus }[]> {
  const found: { worker: string; status: TelopWorkerStatus }[] = [];
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(
      cursor,
      'MATCH',
      redisKeys.workerTelopPattern,
      'COUNT',
      100,
    );
    cursor = next;
    for (const key of keys) {
      const raw = await redis.get(key);
      if (raw === null) continue;
      try {
        const parsed = telopStatusSchema.safeParse(JSON.parse(raw));
        const worker = /^mirune:worker:(.*):telop$/.exec(key)?.[1];
        if (parsed.success && worker !== undefined) found.push({ worker, status: parsed.data });
      } catch {
        // 壊れた値は、ないものとして扱う
      }
    }
  } while (cursor !== '0');
  return found.sort((a, b) => a.worker.localeCompare(b.worker));
}
