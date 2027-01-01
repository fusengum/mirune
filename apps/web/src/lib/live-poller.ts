/**
 * 画面の数字や進み具合を、画面を読み直さずに取り直すためのポーラー。
 *
 * 決まり：
 * - 見えている間だけ、一定の間隔で取りに行く。タブが隠れたら止め、戻ったらすぐ1回取りに行って間隔を続ける
 * - 前の取りに行く処理が終わっていなければ、重ねて取りに行かない
 * - 401が返ったら、それ以降は取りに行かない
 * - 取れなかった（通信の不調、サーバーの不調）ときは何も変えず、次の間隔で取り直す（`onFail`で部品に知らせる）。
 *   続けて取れないときは、間隔を倍々に延ばす（BACKOFF_MAX_MSまで）。取れたら元の間隔に戻す
 * Reactには依存しない（部品側は`components/useLivePoll.ts`）。
 *
 * @see docs/design/motion.md §5
 * @module
 */

/** 取りに行った結果 */
export type LiveResult<T> =
  | { kind: 'ok'; data: T }
  /** 401。入り直すまで取れないので、取りに行くのを止める */
  | { kind: 'unauthorized' }
  /** 取れなかった。表示はそのままにして、次の間隔で取り直す */
  | { kind: 'error' };

/** {@link createLivePoller}の設定 */
export interface LivePollerOptions<T> {
  /** 取りに行く間隔（ミリ秒） */
  intervalMs: number;
  /** 1回取りに行く。signalは、止めたとき・隠れたときに中断される */
  run: (signal: AbortSignal) => Promise<LiveResult<T>>;
  /** 取れたデータを受ける */
  onData: (data: T) => void;
  /** 取れなかった（通信の不調、サーバーの不調、401）。表示が古いままだと知らせるために使う */
  onFail?: (kind: 'error' | 'unauthorized') => void;
  /** ページが見えているか */
  isVisible: () => boolean;
  /** 見え方が変わったときの通知を受ける。返す関数で受けるのをやめる */
  subscribeVisibility: (listener: () => void) => () => void;
}

/** {@link createLivePoller}が返す操作 */
export interface LivePoller {
  /** 取りに行き始める（見えていなければ、見えたときから） */
  start: () => void;
  /** 取りに行くのをやめる（取りに行っている最中のものは中断し、結果も使わない） */
  stop: () => void;
  /** いますぐ1回取りに行く（操作のあとなど）。取りに行っている最中のものは捨てて取り直す。止めているか隠れているときは何もしない */
  refreshNow: () => void;
}

/** この回数続けて取れなかったら、間隔を延ばし始める（それまでは表示が古いと知らせるのを遅らせない） */
const BACKOFF_AFTER = 3;
/** 延ばした間隔の上限 */
const BACKOFF_MAX_MS = 60_000;

/**
 * ポーラーを作る。作っただけでは取りに行かない（`start`で始める）。
 *
 * @param options 取りに行く処理、間隔、見え方の監視
 * @returns 開始・停止・即時の取り直しの操作
 */
export function createLivePoller<T>(options: LivePollerOptions<T>): LivePoller {
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight: AbortController | null = null;
  let unsubscribe: (() => void) | null = null;
  let running = false;
  /** 401を受けた。start()し直すまで取りに行かない */
  let halted = false;
  /** 続けて取れなかった回数と、間隔で取りに行くのを見送る残りの回数 */
  let failures = 0;
  let skip = 0;
  const maxSkip = Math.max(1, Math.round(BACKOFF_MAX_MS / options.intervalMs)) - 1;

  const clearTimer = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };
  const abort = () => {
    inFlight?.abort();
    inFlight = null;
  };

  const fetchOnce = () => {
    if (!running || halted || inFlight !== null) return;
    const controller = new AbortController();
    inFlight = controller;
    void options
      .run(controller.signal)
      .catch((): LiveResult<T> => ({ kind: 'error' }))
      .then((result) => {
        if (inFlight === controller) inFlight = null;
        if (!running || controller.signal.aborted) return;
        if (result.kind === 'ok') {
          failures = 0;
          skip = 0;
          options.onData(result.data);
        } else {
          failures += 1;
          skip = Math.min(2 ** Math.max(0, failures - BACKOFF_AFTER + 1) - 1, maxSkip);
          if (result.kind === 'unauthorized') {
            halted = true;
            clearTimer();
          }
          options.onFail?.(result.kind);
        }
      });
  };

  const startTimer = () => {
    clearTimer();
    if (halted) return;
    timer = setInterval(() => {
      if (skip > 0) skip -= 1;
      else fetchOnce();
    }, options.intervalMs);
  };

  const onVisibility = () => {
    if (!running) return;
    if (options.isVisible()) {
      fetchOnce();
      startTimer();
    } else {
      clearTimer();
      abort();
    }
  };

  return {
    start() {
      if (running) return;
      running = true;
      halted = false;
      failures = 0;
      skip = 0;
      unsubscribe = options.subscribeVisibility(onVisibility);
      if (options.isVisible()) startTimer();
    },
    stop() {
      running = false;
      clearTimer();
      abort();
      unsubscribe?.();
      unsubscribe = null;
    },
    refreshNow() {
      if (!running || !options.isVisible()) return;
      // 操作の前に取りに行ったものは古いので、中断して取り直す
      abort();
      fetchOnce();
    },
  };
}

/**
 * `fetch`の結果を取りに行った結果に直す。ふつうのJSONのAPI向け。
 *
 * @param url 取りに行くURL
 * @param parse 応答の本文を画面向けのデータにする関数。nullを返したら取れなかった扱い
 * @param signal 中断のシグナル
 * @param fetchFn `fetch`の実装（テストで差し替える）
 * @returns 取りに行った結果。401は`unauthorized`、通信の不調と本文の不備は`error`
 */
export async function fetchLive<T>(
  url: string,
  parse: (body: unknown) => T | null,
  signal: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<LiveResult<T>> {
  const response = await fetchFn(url, { cache: 'no-store', signal });
  if (response.status === 401) return { kind: 'unauthorized' };
  if (!response.ok) return { kind: 'error' };
  const data = parse(await response.json().catch(() => null));
  return data === null ? { kind: 'error' } : { kind: 'ok', data };
}
