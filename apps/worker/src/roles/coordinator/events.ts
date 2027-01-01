/**
 * mirakcの`/events`（SSE）の購読と、イベントをcoordinatorのやることに読み替える処理。
 *
 * SSEは突き合わせを早めるシグナルにすぎない（取りこぼしは突き合わせが拾う）。全録のチューナー別のmirakcごとに接続し、
 * 切れたら待ってつなぎ直す。呼び出す側はcoordinator本体。
 *
 * @see docs/design/timeshift-hot-change.md §4.8
 * @module
 */
import type { Logger } from 'pino';
import { type MirakcEvent, subscribeMirakcEvents } from '@mirune/shared/mirakc';

/** mirakcのイベントから読み替えた、coordinatorがやること */
export type EventAction =
  | { kind: 'reconcile'; recorder: string }
  | { kind: 'epg'; serviceId: number }
  | { kind: 'recorder-stopped'; recorder: string }
  /** 予約録画の変化（予約・視聴用のmirakc Bのイベント）。予約の突き合わせを早めるシグナル */
  | { kind: 'reservation'; programId: number };

/**
 * mirakcのイベントを、やることに読み替える。SSEは突き合わせを早めるシグナルにすぎない。
 *
 * - `record-started`：次の番組の録画が始まったシグナル。前の番組はrecords APIで`recording: false`になる
 * - `record-updated`：`recordId`が録画IDではない（更新時刻の秒）ので無視する
 * - `record-ended`：番組が普通に終わっても出ない。出たときだけ、シグナルの1つとして扱う
 *
 * @param event - mirakcのイベント
 * @returns やること。無視するイベントでは空の配列
 */
export function eventActions(event: MirakcEvent): EventAction[] {
  switch (event.name) {
    case 'timeshift.record-started':
    case 'timeshift.record-ended':
    case 'timeshift.started':
      return [{ kind: 'reconcile', recorder: event.data.recorder }];
    case 'timeshift.stopped':
      return [
        { kind: 'recorder-stopped', recorder: event.data.recorder },
        { kind: 'reconcile', recorder: event.data.recorder },
      ];
    case 'epg.programs-updated':
      return [{ kind: 'epg', serviceId: event.data.serviceId }];
    case 'recording.started':
    case 'recording.stopped':
    case 'recording.failed':
    case 'recording.rescheduled':
      return [{ kind: 'reservation', programId: event.data.programId }];
    case 'timeshift.record-updated':
    case 'timeshift.timeline':
    case 'tuner.status-changed':
    case 'onair.program-changed':
      return [];
  }
}

/** {@link runEventLoop}の設定 */
export interface EventLoopOptions {
  /** 接続先のmirakcのURL */
  baseUrl: string;
  /** 止めるシグナル。中止されたら購読を終える */
  signal: AbortSignal;
  /** ロガー */
  log: Logger;
  /** 再接続の待ちの最小（ミリ秒） */
  backoffMinMs: number;
  /** 再接続の待ちの上限（ミリ秒） */
  backoffMaxMs: number;
  /** イベントが来ないまま経ったら接続を切る時間（ミリ秒） */
  idleTimeoutMs: number;
  /** 接続できるたびに呼ぶ。切れている間に取りこぼした分を突き合わせで拾う */
  onOpen: () => void;
  /** 接続していたのが切れた・閉じたときに呼ぶ（止めるシグナルで終わるときは呼ばない。つながらないまま再試行している間も呼ばない） */
  onClose?: (reason: 'closed' | 'error') => void;
  /** イベントを受けるたびに呼ぶ */
  onEvent: (event: MirakcEvent) => void;
  /** 待つ関数（テストで差し替える）。既定は{@link abortableSleep} */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/**
 * 中断できる待ち。シグナルが中止されたら、待ちきらずに終わる。
 *
 * @param ms - 待つ時間（ミリ秒）
 * @param signal - 中断のシグナル
 * @returns 待ち終わったら解決するPromise（中断されても解決し、拒否はしない）
 */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * `/events`を購読し続ける。切れたら待ってつなぎ直す（待ちは倍々で上限まで、つながったら戻す）。
 *
 * @param options - 接続先、止めるシグナル、再接続の待ち、イベントを受ける関数
 * @returns 止めるシグナルで終わったときに解決するPromise
 */
export async function runEventLoop(options: EventLoopOptions): Promise<void> {
  const { signal, log } = options;
  const sleep = options.sleep ?? abortableSleep;
  // signal.abortedは、条件で一度確かめると型の上では変わらないものとして扱われてしまう
  const aborted = () => signal.aborted;
  let backoff = options.backoffMinMs;
  // 接続できていたか（onCloseを、つながっていたときだけ呼ぶ）
  const link = { connected: false };
  while (!aborted()) {
    try {
      for await (const event of subscribeMirakcEvents(options.baseUrl, {
        signal,
        idleTimeoutMs: options.idleTimeoutMs,
        onOpen: () => {
          backoff = options.backoffMinMs;
          link.connected = true;
          log.info('mirakcの /events に接続した');
          options.onOpen();
        },
      })) {
        options.onEvent(event);
      }
      if (!aborted()) {
        log.warn('mirakcの /events が閉じた');
        if (link.connected) options.onClose?.('closed');
      }
    } catch (error) {
      if (aborted()) break;
      log.warn({ err: error, retryInMs: backoff }, 'mirakcの /events が切れた');
      if (link.connected) options.onClose?.('error');
    }
    link.connected = false;
    await sleep(backoff, signal);
    backoff = Math.min(backoff * 2, options.backoffMaxMs);
  }
}

/** {@link runEventLoops}の設定 */
export interface EventLoopsOptions extends Omit<
  EventLoopOptions,
  'baseUrl' | 'onOpen' | 'onClose' | 'log'
> {
  /** ロガー */
  log: Logger;
  /** つなぐ先（全録のチューナー別のmirakcのURL。1プロセスの形なら`MIRAKC_A_URL`のみ）を返す。読めなければ例外 */
  endpoints: () => Promise<string[]>;
  /** つなぐ先を見直す間隔 */
  refreshMs: number;
  /** 接続できるたびに、接続先を渡して呼ぶ */
  onOpen: (endpoint: string) => void;
  /** 接続していたのが切れた・閉じたときに、接続先を渡して呼ぶ */
  onClose?: (endpoint: string, reason: 'closed' | 'error') => void;
}

/**
 * 全録のチューナー別のmirakcごとに`/events`につなぐ。チューナー別のmirakcが増えればつなぎ、なくなれば切る。
 * 1つのチューナー別のmirakcが起こし直している間も、ほかのチューナー別のmirakcのイベントは続けて受ける。
 * 止めるシグナルで、すべて切って終わる。
 *
 * @param options - つなぐ先の取得、見直す間隔、止めるシグナル、イベントを受ける関数
 * @returns 止めるシグナルで終わったときに解決するPromise
 * @see docs/design/timeshift-hot-change.md §4.8
 */
export async function runEventLoops(options: EventLoopsOptions): Promise<void> {
  const { signal, log } = options;
  const sleep = options.sleep ?? abortableSleep;
  const loops = new Map<string, { abort: AbortController; done: Promise<void> }>();
  const stopLoop = async (endpoint: string) => {
    const loop = loops.get(endpoint);
    if (loop === undefined) return;
    loops.delete(endpoint);
    loop.abort.abort();
    await loop.done;
  };
  while (!signal.aborted) {
    let endpoints: string[] | null = null;
    try {
      endpoints = await options.endpoints();
    } catch (error) {
      // 読めないときは、今つないでいる先のまま続ける
      log.warn({ err: error }, '全録のチューナー別のmirakcの一覧を読めなかった');
    }
    if (endpoints !== null) {
      const wanted = new Set(endpoints);
      for (const endpoint of [...loops.keys()]) {
        if (!wanted.has(endpoint)) {
          log.info({ endpoint }, '全録のチューナー別のmirakcがなくなったので、/events を切る');
          await stopLoop(endpoint);
        }
      }
      for (const endpoint of wanted) {
        if (loops.has(endpoint)) continue;
        const abort = new AbortController();
        const onAbort = () => {
          abort.abort();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        const done = runEventLoop({
          ...options,
          baseUrl: endpoint,
          signal: abort.signal,
          log: endpoints.length > 1 ? log.child({ endpoint }) : log,
          onOpen: () => {
            options.onOpen(endpoint);
          },
          onClose: (reason) => {
            options.onClose?.(endpoint, reason);
          },
        }).finally(() => {
          signal.removeEventListener('abort', onAbort);
        });
        loops.set(endpoint, { abort, done });
      }
    }
    await sleep(options.refreshMs, signal);
  }
  await Promise.all([...loops.keys()].map(stopLoop));
}
