/**
 * 再生画面の操作部の出し入れを扱うフック。
 *
 * 再生中は一定時間操作がなければ隠し、マウスの動き・タップで出す。一時停止中・移動の保留中・「その他」を
 * 開いている間は出したままにする（隠すタイマーも、その間は何もしない）。
 *
 * @module
 */

'use client';

import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { HIDE_CONTROLS_MS } from '../../lib/player-types';

/** {@link useControls}の引数 */
interface Options {
  /** 再生する映像の要素 */
  videoRef: RefObject<HTMLVideoElement | null>;
  /** 保留中の移動の位置。なければ`null` */
  pendingRef: RefObject<number | null>;
  /** 一時停止の表示か（画面に出している値） */
  paused: boolean;
  /** 保留中の移動があるか（画面に出している値） */
  pending: boolean;
}

/**
 * 操作部の表示状態と、出し入れの操作を作る。
 *
 * @param input 映像と保留中の移動の参照、一時停止・保留の表示値
 * @returns `visible`（操作部を出すか）、`moreOpen`、出し入れ・「その他」の開閉・つまんでいる間の指定の操作
 */
export function useControls({ videoRef, pendingRef, paused, pending }: Options) {
  const [controlsVisible, setControlsVisible] = useState(true);
  /** 狭い画面の「その他」（下から出る枠）が開いているか。開いている間は操作部を隠さない */
  const [moreOpen, setMoreOpen] = useState(false);
  const moreOpenRef = useRef(false);
  /** シークバーをつまんでいる間は隠さない */
  const scrubbingRef = useRef(false);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 操作部が見えているか（タイマーの中から読むためのコピー） */
  const visibleRef = useRef(true);

  /** 隠すタイマーを掛け直す。時間が来たとき、隠してよい状態なら隠す */
  const scheduleHide = useCallback(() => {
    if (hideTimerRef.current !== null) clearTimeout(hideTimerRef.current);
    hideTimerRef.current = setTimeout(() => {
      const video = videoRef.current;
      if (
        video === null ||
        video.paused ||
        pendingRef.current !== null ||
        scrubbingRef.current ||
        moreOpenRef.current
      )
        return;
      setControlsVisible(false);
    }, HIDE_CONTROLS_MS);
  }, [videoRef, pendingRef]);

  /** 操作部を出し、隠すタイマーを掛け直す */
  const reveal = useCallback(() => {
    setControlsVisible(true);
    scheduleHide();
  }, [scheduleHide]);

  const visible = controlsVisible || paused || pending || moreOpen;
  useEffect(() => {
    visibleRef.current = visible;
  }, [visible]);

  /** シークバーをつまんでいるかを覚える。つまんでいる間は隠さない */
  const setScrubbing = useCallback((value: boolean) => {
    scrubbingRef.current = value;
  }, []);

  /** 「その他」を開く。開いている間は隠さない */
  const openMore = useCallback(() => {
    moreOpenRef.current = true;
    setMoreOpen(true);
  }, []);
  /** 「その他」を閉じ、操作部を出す */
  const closeMore = useCallback(() => {
    moreOpenRef.current = false;
    setMoreOpen(false);
    reveal();
  }, [reveal]);

  /** スマホの1回のタップ：操作部の出し入れ（再生中で出ていれば隠す、それ以外は出す） */
  const toggleControlsByTap = useCallback(() => {
    const video = videoRef.current;
    if (
      visibleRef.current &&
      video !== null &&
      !video.paused &&
      pendingRef.current === null &&
      !moreOpenRef.current
    )
      setControlsVisible(false);
    else reveal();
  }, [videoRef, pendingRef, reveal]);

  useEffect(
    () => () => {
      if (hideTimerRef.current !== null) clearTimeout(hideTimerRef.current);
    },
    [],
  );

  return {
    visible,
    moreOpen,
    setScrubbing,
    setControlsVisible,
    reveal,
    openMore,
    closeMore,
    toggleControlsByTap,
  };
}
