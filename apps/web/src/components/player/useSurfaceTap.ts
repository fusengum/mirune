/**
 * 映像の面のタップ・クリックと、キーボード操作の結果の表示のフック（再生画面）。
 *
 * PCはクリックで再生・一時停止、ダブルクリックで全画面の切り替え。スマホは1回で操作部の出し入れ、
 * ダブルタップで10秒移動する。判定は`lib/player-tap.ts`。
 *
 * @see docs/design/playback.md §11.4
 * @module
 */

'use client';

import {
  type MouseEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  DOUBLE_TAP_MS,
  INITIAL_TAP_STATE,
  TAP_CHAIN_MS,
  type TapSide,
  type TapState,
  expirePendingTap,
  onTap,
} from '../../lib/player-tap';
import { type KeyFlash } from '../../lib/player-keys';

/** {@link useSurfaceTap}の引数 */
interface Options {
  /** 再生中か */
  playing: boolean;
  /** データ放送を開いているか（開いている間は、ダブルタップを奪わない） */
  dataBroadcastOpen: boolean;
  /** 再生と一時停止を切り替える */
  togglePlay: () => void;
  /** 操作部を出す */
  reveal: () => void;
  /** 操作部の出し入れ（タップ用） */
  toggleControlsByTap: () => void;
  /** 現在位置から相対で移動する（秒。負は戻る） */
  seekBy: (deltaSec: number) => void;
  /** 全画面を切り替える */
  toggleFullscreen: () => void;
}

/**
 * 映像の面のタップ・クリックの処理を作る。
 *
 * @param input 再生の状態と、タップに応じて呼ぶ操作の一式
 * @returns ダブルタップで動いた分の表示（`tapSeek`）、ポインターを離したとき・ダブルクリックのハンドラー
 */
export function useSurfaceTap({
  playing,
  dataBroadcastOpen,
  togglePlay,
  reveal,
  toggleControlsByTap,
  seekBy,
  toggleFullscreen,
}: Options) {
  const tapRef = useRef<TapState>(INITIAL_TAP_STATE);
  const singleTapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 最後に離した指・マウスの種類。タッチの2回で起きるdblclickは、ダブルタップの10秒移動に任せる */
  const lastPointerTypeRef = useRef<string>('mouse');
  /** ダブルタップで動いた分の表示（押した側に「10秒」）。keyは出し直しのため */
  const [tapSeek, setTapSeek] = useState<{ side: TapSide; sec: number; key: number } | null>(null);
  const tapSeekTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * 映像の面（操作部の外）をタップ・クリックしたとき。
   *
   * @param event ポインターを離したときのイベント
   */
  const onSurfacePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    lastPointerTypeRef.current = event.pointerType;
    if (!playing) return;
    if (event.pointerType !== 'touch') {
      // PC：クリックで再生・一時停止（10秒の移動は ←→ キー）
      togglePlay();
      reveal();
      return;
    }
    // データ放送を開いている間は、ダブルタップを奪わない（1回のタップの出し入れのみ、待たずに）
    if (dataBroadcastOpen) {
      toggleControlsByTap();
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const result = onTap(tapRef.current, {
      at: performance.now(),
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
      width: rect.width,
    });
    tapRef.current = result.state;
    if (singleTapTimerRef.current !== null) {
      clearTimeout(singleTapTimerRef.current);
      singleTapTimerRef.current = null;
    }
    if (result.action.kind === 'wait') {
      // 1回目：2回目が来なければ出し入れ（300ミリ秒。待ちすぎると1回のタップが遅く感じる）
      singleTapTimerRef.current = setTimeout(() => {
        singleTapTimerRef.current = null;
        tapRef.current = expirePendingTap(tapRef.current);
        toggleControlsByTap();
      }, DOUBLE_TAP_MS);
      return;
    }
    // ダブルタップ（と、その直後の重ねるタップ）：左は10秒戻る、右は10秒進む。押した側に合計を出す
    const { side, deltaSec, shownSec } = result.action;
    seekBy(deltaSec);
    setTapSeek({ side, sec: shownSec, key: Date.now() });
    if (tapSeekTimerRef.current !== null) clearTimeout(tapSeekTimerRef.current);
    tapSeekTimerRef.current = setTimeout(() => {
      tapSeekTimerRef.current = null;
      setTapSeek(null);
    }, TAP_CHAIN_MS);
  };

  useEffect(
    () => () => {
      if (singleTapTimerRef.current !== null) clearTimeout(singleTapTimerRef.current);
      if (tapSeekTimerRef.current !== null) clearTimeout(tapSeekTimerRef.current);
    },
    [],
  );

  /**
   * PC：ダブルクリックで全画面の切り替え。2回のクリックで再生・一時停止は2回切り替わり、元に戻る。
   *
   * @param event ダブルクリックのイベント
   */
  const onSurfaceDoubleClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!playing || lastPointerTypeRef.current === 'touch') return;
    event.preventDefault();
    toggleFullscreen();
  };

  return { tapSeek, onSurfacePointerUp, onSurfaceDoubleClick };
}

/**
 * キーボード操作の結果（「+5秒」「音量55%」など）を短く出す状態を作る。
 *
 * @returns `keyFlash`（表示する内容。`key`は出し直しのため）と、表示する`showKeyFlash`
 */
export function useKeyFlash() {
  const [keyFlash, setKeyFlash] = useState<(KeyFlash & { key: number }) | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const countRef = useRef(0);

  /** 結果を短く出す（YouTubeと同じ見せ方）。移動の連打は合計して出す */
  const showKeyFlash = useCallback((flash: KeyFlash) => {
    countRef.current += 1;
    setKeyFlash({ ...flash, key: countRef.current });
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setKeyFlash(null);
    }, TAP_CHAIN_MS);
  }, []);

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  return { keyFlash, showKeyFlash };
}
