/**
 * 記録をffmpegの標準入力へ流す。
 *
 * ffmpegにHTTPを直接読ませない（Rangeの振る舞いが合わず、-ssも効かない）。
 * 録画中の記録は、読める範囲が伸びるのを待ちながら、伸びた分を続けて流す。記録が終われば標準入力を閉じる。
 * 外部コマンドは呼び出さない（ffmpegの起動は呼び出し側）。
 *
 * @see docs/design/playback.md §9.3
 * @module
 */
import { Transform, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { RecordReader } from './record-reader';

/** {@link feed}の引数 */
export interface FeedOptions {
  /** 読み出し元の記録 */
  reader: RecordReader;
  /** 記録の頭からの、読み始めるバイト位置 */
  startRel: number;
  /** 流し先（ffmpegの標準入力） */
  stdin: Writable;
  /** 中止のシグナル。中止されると、流すのをやめて標準入力を閉じる */
  signal: AbortSignal;
  /** 録画中に、読める範囲を見に行く間隔 */
  pollMs?: number;
  /** 流している途中の失敗の通知（中止によるものは除く） */
  onError?: (error: unknown) => void;
  /** 最初のデータが読めたとき（開始の内訳の計測用） */
  onFirstChunk?: () => void;
  /** 流したバイト列のコピー（データ放送の取り出しに使う。ffmpegに流すのと同じ順・同じ中身） */
  onData?: (chunk: Buffer) => void;
  /**
   * 流す前にバイト列を置き換える（状態を持ってよい。録画中に伸びた分も、続けて同じ関数に渡す）。
   * 頭の音声の先行分を除くのに使う（lead-trim.ts）
   */
  transform?: (chunk: Buffer) => Buffer;
}

/**
 * 指定の時間だけ待つ。中止されたら、すぐ戻る
 *
 * @param ms 待つ時間（ミリ秒）
 * @param signal 中止のシグナル
 * @returns 待ち終わったとき（中止も含む）に解決する
 */
const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

/**
 * 流し終わる（または止められる）まで流す。失敗はonErrorに渡して、例外にはしない（ffmpegの終了コードで分かる）
 *
 * @param options 読み出し元、流し先、開始位置、各種の通知
 * @returns 流し終えた、記録の頭からのバイト位置
 */
export async function feed(options: FeedOptions): Promise<{ endedAtRel: number }> {
  const { reader, stdin, signal } = options;
  const pollMs = options.pollMs ?? 2000;
  let pos = options.startRel;
  let firstSeen = false;
  try {
    while (!signal.aborted) {
      const snapshot = await reader.snapshot();
      if (snapshot.readableBytes > pos) {
        const source = await reader.open(pos, snapshot.readableBytes, signal);
        if (!firstSeen && options.onFirstChunk !== undefined) {
          firstSeen = true;
          source.once('data', options.onFirstChunk);
        }
        const { transform, onData } = options;
        if (transform === undefined) {
          if (onData !== undefined) source.on('data', onData);
          await pipeline(source, stdin, { end: false, signal });
        } else {
          const replaced = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              const out = transform(chunk);
              if (out.length > 0) onData?.(out);
              callback(null, out.length > 0 ? out : undefined);
            },
          });
          await pipeline(source, replaced, stdin, { end: false, signal });
        }
        pos = snapshot.readableBytes;
        continue;
      }
      if (!snapshot.recording) break;
      await sleep(pollMs, signal);
    }
  } catch (error) {
    if (!signal.aborted) options.onError?.(error);
  } finally {
    // 相手がもう終わっていれば何も起きない
    if (!stdin.destroyed) stdin.end();
  }
  return { endedAtRel: pos };
}
