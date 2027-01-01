/**
 * 視聴のために動いているトランスコードの数を、Redisに書くレポーター。
 *
 * Redisのキーは`redisKeys.workerTranscodes`。同じworkerのencoderが読んで、変換の同時数を減らす。
 * streamerのsessions.tsが作る。キュー（BullMQ）は使わない。
 *
 * @see docs/design/playback.md §9.2
 * @module
 */
import type { Logger } from 'pino';
import { TRANSCODES_REFRESH_MS, TRANSCODES_TTL_SECONDS } from '@mirune/shared/domain';
import { redisKeys } from '@mirune/shared/queue';

/** Redisのうち、ここで使う部分（テストで差し替える） */
export interface TranscodeStore {
  /** 値を期限つきで書く */
  set: (key: string, value: string, mode: 'EX', seconds: number) => Promise<unknown>;
  /** 値を消す */
  del: (key: string) => Promise<unknown>;
}

/** {@link createTranscodeReporter}の引数 */
export interface TranscodeReporterOptions {
  /** 書き込み先のRedis */
  store: TranscodeStore;
  /** workerの名前（キーに使う） */
  workerName: string;
  /** いま映像を変換しているセッションの数 */
  count: () => number;
  /** ログの出力先 */
  log: Logger;
  /** 定期に書き直す間隔（ミリ秒） */
  refreshMs?: number;
  /** 値の期限（秒） */
  ttlSeconds?: number;
}

/** トランスコードの数を書くレポーター */
export interface TranscodeReporter {
  /** 数が変わったときに、すぐ書く（次の定期を待たない） */
  publish: (count: number) => void;
  /** 定期の書き直しを止めて、数を消す */
  stop: () => Promise<void>;
}

/**
 * 視聴のために動いているトランスコードの数を、Redisに期限つきで書く（同じworkerのencoderが読んで、変換の
 * 同時数を減らす）。数が変わったときと、定期（心拍）に書き直す。streamerが落ちると期限で消え、
 * 数が残ったまま変換が絞られ続けることはない。0のときは消す。書けなくても再生には影響しない（ログのみ）
 *
 * @param options 書き込み先、workerの名前、数を返す関数
 * @returns レポーター
 */
export function createTranscodeReporter(options: TranscodeReporterOptions): TranscodeReporter {
  const key = redisKeys.workerTranscodes(options.workerName);
  const ttl = options.ttlSeconds ?? TRANSCODES_TTL_SECONDS;
  let stopped = false;
  let failing = false;

  const write = async (count: number): Promise<void> => {
    if (stopped) return;
    try {
      if (count > 0) await options.store.set(key, String(count), 'EX', ttl);
      else await options.store.del(key);
      failing = false;
    } catch (error) {
      // 続けて失敗しても、ログは最初の1回だけ
      if (!failing) options.log.warn({ err: error }, '視聴の変換の数をRedisに書けなかった');
      failing = true;
    }
  };

  const timer = setInterval(() => {
    void write(options.count());
  }, options.refreshMs ?? TRANSCODES_REFRESH_MS);
  timer.unref();

  return {
    publish: (count) => {
      void write(count);
    },
    stop: async () => {
      clearInterval(timer);
      // Redisに届かないときに、止めるのを待たせない
      await Promise.race([write(0), new Promise<void>((resolve) => setTimeout(resolve, 2_000))]);
      stopped = true;
    },
  };
}
