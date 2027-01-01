/**
 * 録画中の番組を見ている間、画面の元の情報を取り直すフック（再生画面）。
 *
 * @see docs/design/reservation.md §16
 * @module
 */

'use client';

import { useEffect, useRef } from 'react';

/** 録画中の番組で、画面の元の情報（線・全長・「録画中」の表示）を取り直す間隔（続きの録画が増えるのを拾う） */
export const WATCH_REFRESH_MS = 30_000;

/**
 * 録画中の番組を見ている間、画面の元の情報を取り直す（`router.refresh()`。docs/design/reservation.md §16.4、§16.5）。
 *
 * - 録画が終わったとき（セッションの`recording`が真から偽に変わったとき）：全長・「録画中」の表示・ダウンロード・
 *   削除のボタンが録画済みの形になる
 * - 線に録画中の録画があるあいだ、または番組が放送中のあいだ、30秒ごと：見ている間に続きの録画が増えるのを拾う
 *
 * 実体の番号は変わらないので、プレーヤーは作り直さない（`key`が番組の番号）。
 *
 * @param input 録画中かの状態、番組の終わりの時刻、取り直す関数
 */
export function useWatchRefresh({
  liveRecording,
  timelineRecording,
  programEndsAtMs,
  refresh,
}: {
  /** セッションが録画中か。セッションがなければ`null` */
  liveRecording: boolean | null;
  /** タイムラインの最後の録画が録画中 */
  timelineRecording: boolean;
  /** 番組の終わりの時刻（UNIXミリ秒） */
  programEndsAtMs: number;
  /** 画面の元の情報を取り直す（`router.refresh`） */
  refresh: () => void;
}): void {
  // 呼び出し側が毎回作る関数でも、タイマーを張り直さない
  const refreshRef = useRef(refresh);
  useEffect(() => {
    refreshRef.current = refresh;
  });
  const previous = useRef<boolean | null>(null);
  useEffect(() => {
    if (previous.current === true && liveRecording === false) refreshRef.current();
    previous.current = liveRecording;
  }, [liveRecording]);

  useEffect(() => {
    if (!timelineRecording && Date.now() >= programEndsAtMs) return;
    const timer = setInterval(() => {
      if (!timelineRecording && Date.now() >= programEndsAtMs) return;
      refreshRef.current();
    }, WATCH_REFRESH_MS);
    return () => {
      clearInterval(timer);
    };
  }, [timelineRecording, programEndsAtMs]);
}
