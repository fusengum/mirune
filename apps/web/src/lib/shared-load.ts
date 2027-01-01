/**
 * 読み込みのまとめ。DBの接続などをキーに、短い間の同じ読み込みを1回にする。
 *
 * @module
 */
/**
 * 同じ相手（DBの接続など）への読み込みを、一定の期間まとめる。
 *
 * 同時の呼び出しは1つの読み込みを待ち、期間内の呼び出しは同じ結果を使う。失敗した読み込みは残さない（次の呼び出しで読み直す）。
 * 返す関数の`clear`は、書き込みのあとに古い結果を使わないために消す。
 *
 * @param load キー（DBの接続など）から値を読む関数
 * @param ttlMs 結果を使い回す時間（ミリ秒）
 * @returns キーごとに読み込みをまとめる関数。`clear(key)`でそのキーの結果を捨てる
 */
export function sharedLoad<K extends object, T>(
  load: (key: K) => Promise<T>,
  ttlMs: number,
): ((key: K) => Promise<T>) & { clear: (key: K) => void } {
  const cache = new WeakMap<K, { at: number; promise: Promise<T> }>();
  const get = (key: K): Promise<T> => {
    const now = Date.now();
    const hit = cache.get(key);
    if (hit !== undefined && now - hit.at < ttlMs) return hit.promise;
    const promise = load(key);
    cache.set(key, { at: now, promise });
    promise.catch(() => {
      if (cache.get(key)?.promise === promise) cache.delete(key);
    });
    return promise;
  };
  return Object.assign(get, { clear: (key: K) => void cache.delete(key) });
}
