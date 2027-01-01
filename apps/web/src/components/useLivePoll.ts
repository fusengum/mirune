/**
 * 見えている間だけ数秒おきに取りに行くポーリングのフック。タブが隠れている間は止める。
 *
 * @see docs/design/motion.md §5
 * @module
 */
'use client';

import { useCallback, useEffect, useRef } from 'react';
import { type LivePoller, type LiveResult, createLivePoller } from '../lib/live-poller';

/** ブラウザのページの見え方（タブが隠れたか）で動かす、createLivePollerの受け口 */
const documentVisibility = {
  isVisible: () => document.visibilityState === 'visible',
  subscribeVisibility: (listener: () => void) => {
    document.addEventListener('visibilitychange', listener);
    return () => {
      document.removeEventListener('visibilitychange', listener);
    };
  },
};

/** この回数続けて取れなかったら、表示が古いと知らせる */
const STALE_AFTER = 3;

/**
 * 見えている間だけ、数秒おきに取りに行く（lib/live-poller.ts）。取れた値は`onData`に渡す。
 * `enabled`がfalseの間は何もしない。返す関数は、いますぐ1回取りに行く（操作のあとなど）。
 * `run`と`onData`は毎回作り直してよい（最新のものを使う。間隔や`enabled`が変わったときだけ張り直す）。
 *
 * @param options - ポーリングの設定
 * @param options.enabled - falseの間は何もしない（既定はtrue）
 * @param options.intervalMs - 取りに行く間隔（ミリ秒）
 * @param options.run - 1回取りに行く関数。signalで中断される
 * @param options.onData - 取れた値を受け取る関数
 * @param options.onStale - 続けて取れなかった（表示が古い）かどうかが変わったときに呼ぶ関数
 * @returns いますぐ1回取りに行く関数
 */
export function useLivePoll<T>({
  enabled = true,
  intervalMs,
  run,
  onData,
  onStale,
}: {
  enabled?: boolean;
  intervalMs: number;
  run: (signal: AbortSignal) => Promise<LiveResult<T>>;
  onData: (data: T) => void;
  /** 続けて取れなかった（表示が古い）かどうかが変わったとき */
  onStale?: (stale: boolean) => void;
}): () => void {
  const runRef = useRef(run);
  const onDataRef = useRef(onData);
  const onStaleRef = useRef(onStale);
  const pollerRef = useRef<LivePoller | null>(null);
  useEffect(() => {
    runRef.current = run;
    onDataRef.current = onData;
    onStaleRef.current = onStale;
  });

  useEffect(() => {
    if (!enabled) return;
    let failures = 0;
    const poller = createLivePoller<T>({
      intervalMs,
      run: (signal) => runRef.current(signal),
      onData: (data) => {
        if (failures >= STALE_AFTER) onStaleRef.current?.(false);
        failures = 0;
        onDataRef.current(data);
      },
      onFail: (kind) => {
        // 401は取るのをやめるので、回数を待たずに知らせる
        failures = kind === 'unauthorized' ? STALE_AFTER : failures + 1;
        if (failures === STALE_AFTER) onStaleRef.current?.(true);
      },
      ...documentVisibility,
    });
    pollerRef.current = poller;
    poller.start();
    return () => {
      poller.stop();
      if (pollerRef.current === poller) pollerRef.current = null;
    };
  }, [enabled, intervalMs]);

  return useCallback(() => {
    pollerRef.current?.refreshNow();
  }, []);
}
