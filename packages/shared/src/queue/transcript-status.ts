/**
 * 文字起こしの状況のRedisの値。encoderが`redisKeys.workerAsr`に書き、coordinatorと管理コマンドとwebが読む。
 * 値の形はここに置いて、読み手と書き手で揃える。
 *
 * @see docs/design/transcript-search.md §7.12
 * @module
 */
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { redisKeys } from './names';

/**
 * asr（音声の文字起こしの口）の状態。absent（設定していない）、unreachable（つながらない）、
 * downloading（モデルを取得中）、ready（使える）、error（失敗）
 */
export const asrStates = ['absent', 'unreachable', 'downloading', 'ready', 'error'] as const;

/** 1台のencoderの文字起こしの状態のスキーマ（期限60秒で書き直す） */
export const asrStatusSchema = z.object({
  /** asrの口を設定しているか（`MIRUNE_ASR_URL`） */
  configured: z.boolean(),
  state: z.enum(asrStates),
  /** cuda・cpu。つながっていないときはnull */
  device: z.string().nullable().default(null),
  /** モデルの取得の進み。取得中でなければnull */
  download: z
    .object({
      doneBytes: z.number().nonnegative(),
      totalBytes: z.number().nonnegative(),
      bytesPerSec: z.number().nonnegative(),
    })
    .nullable()
    .default(null),
  /** 失敗の理由（`state = error`のとき）。なければnull */
  error: z.string().nullable().default(null),
  /** 今の止める理由（なければnull） */
  blocked: z.string().nullable().default(null),
  /** 文字起こし中の録画と進み。起こしていなければnull */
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
/** 1台のencoderの文字起こしの状態 */
export type AsrStatus = z.infer<typeof asrStatusSchema>;

/** 待っている録画の数のキー（`redisKeys.transcriptsBacklog`）の期限（秒） */
export const TRANSCRIPTS_BACKLOG_TTL_SECONDS = 15 * 60;

/** 待っている録画の数（`redisKeys.transcriptsBacklog`の値）のスキーマ。atは書いた時刻（UNIXミリ秒） */
export const transcriptBacklogSchema = z.object({
  count: z.number().int().nonnegative(),
  at: z.number(),
});

/**
 * 生きているencoderの文字起こしの状態（マシンの名前つき）を、Redisから集める。読めない値は捨てる。
 *
 * @param redis Redisの接続（`scan`と`get`を使う）
 * @returns マシンの名前と状態の一覧（名前順）
 */
export async function readAsrStatuses(
  redis: Pick<Redis, 'scan' | 'get'>,
): Promise<{ worker: string; status: AsrStatus }[]> {
  const found: { worker: string; status: AsrStatus }[] = [];
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(
      cursor,
      'MATCH',
      redisKeys.workerAsrPattern,
      'COUNT',
      100,
    );
    cursor = next;
    for (const key of keys) {
      const raw = await redis.get(key);
      if (raw === null) continue;
      try {
        const parsed = asrStatusSchema.safeParse(JSON.parse(raw));
        const worker = /^mirune:worker:(.*):asr$/.exec(key)?.[1];
        if (parsed.success && worker !== undefined) found.push({ worker, status: parsed.data });
      } catch {
        // 壊れた値は、ないものとして扱う
      }
    }
  } while (cursor !== '0');
  return found.sort((a, b) => a.worker.localeCompare(b.worker));
}
