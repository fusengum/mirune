/**
 * 変換（encoder）の同時数と開始の可否を決める、副作用のない部分。
 *
 * 視聴のためのトランスコード（streamer）が動いている間は同時数を減らし、変換する時間帯の外では
 * 急ぎでない変換を始めない。encoder（DBにつながない）が使うので、Redisや時計には触らない。
 *
 * @module
 */

/** streamerが書く「いま動いているトランスコードの数」の有効期間（秒）。streamerが落ちると、この時間で消える */
export const TRANSCODES_TTL_SECONDS = 30;

/** streamerが数を書き直す間隔（ミリ秒）。TTLより十分短くする */
export const TRANSCODES_REFRESH_MS = 10_000;

/** encoderが数を読む間隔（ミリ秒）。視聴の始まりにすばやく空けるため、設定の読み直し（1分）より短い */
export const TRANSCODES_POLL_MS = 5_000;

/**
 * 視聴のトランスコードが`active`本動いているときの、変換の同時数。
 * 設定の同時数から視聴の本数を引き、最少は1（変換を止めきらない）。同時数が1のときは減らない。
 * 動いている変換は止めず、次の変換を取らないことで減らす（semaphoreの上限を下げるだけ）。
 *
 * @param configured 設定の同時数
 * @param active 動いている視聴のトランスコードの数
 * @returns 変換の同時数
 */
export function effectiveConcurrency(configured: number, active: number): number {
  const reduced = configured - Math.max(0, Math.floor(active));
  return Math.max(1, Math.min(configured, reduced));
}

/**
 * Redisの値（文字列）から、動いているトランスコードの数を読む。
 *
 * @param raw Redisの値
 * @returns 数。なければ（期限切れ・streamerがない）・壊れていれば0
 */
export function parseTranscodeCount(raw: string | null | undefined): number {
  if (raw === null || raw === undefined) return 0;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 && value <= 64 ? value : 0;
}
