/**
 * 再生画面のキーボード操作のフック。
 *
 * キーの割り当てと、受けてよいか（入力欄・メニュー・プレーヤーの外では奪わない）は`lib/player-keys.ts`で決める。
 * データ放送を開いている間は、BMLのキー（矢印・決定・色ボタン・数字）を先にBMLへ渡す。
 *
 * @see docs/design/playback.md §6.5
 * @module
 */

'use client';

import { type RefObject, useEffect, useRef } from 'react';
import { BML_KEYS } from '../../lib/player-bml';
import {
  type KeyFlash,
  accumulateSeek,
  decideKey,
  nextVolume,
  seekFlashText,
  volumeFlashText,
} from '../../lib/player-keys';
import { TAP_CHAIN_MS } from '../../lib/player-tap';
import { keyTargetOf } from './key-target';

/** {@link useKeyboard}の引数 */
interface Options {
  /** 再生中か。再生中だけリスナーを付ける */
  playing: boolean;
  /** キーボード操作を受ける範囲（映像とデータ放送のリモコン。ページのほかの部分、番組のカードなどは含めない） */
  rootRef: RefObject<HTMLElement | null>;
  /** 再生する映像の要素 */
  videoRef: RefObject<HTMLVideoElement | null>;
  /** データ放送の開閉・キーの受け渡し */
  bml: { open: boolean; available: boolean; toggle: () => void; sendKey: (key: string) => boolean };
  /** 相対位置へ移動する（秒。負は戻る） */
  seekBy: (deltaSec: number) => void;
  togglePlay: () => void;
  setVolume: (value: number) => void;
  toggleMute: () => void;
  toggleFullscreen: () => void;
  toggleCaptions: () => void;
  /** 字幕を表示しているか */
  captionsOn: boolean;
  /** 字幕の操作があるか（字幕のない番組では字幕のキーを無視する） */
  hasCaptionControl: boolean;
  /** 音量の操作があるか */
  showVolume: boolean;
  /** キー操作の結果を画面に一時表示する */
  showKeyFlash: (flash: KeyFlash) => void;
  /** 操作部を出す */
  reveal: () => void;
}

/**
 * キーボード操作を受ける。
 *
 * キーを受けたときの処理は最新の状態を見るため、描画のたびにrefへ入れ替え、リスナーは再生中に1つだけ付ける。
 *
 * @param options 再生の状態と、キーに応じて呼ぶ操作の一式
 */
export function useKeyboard(options: Options): void {
  const { playing, rootRef, videoRef } = options;
  /** 連続して押した ← → J Lの移動の合計（マーカーに足し込む） */
  const keySeekRef = useRef<{ sec: number; at: number } | null>(null);
  const keyHandlerRef = useRef<(event: KeyboardEvent) => void>(() => undefined);

  const handleKey = (event: KeyboardEvent) => {
    const {
      bml,
      seekBy,
      togglePlay,
      setVolume,
      toggleMute,
      toggleFullscreen,
      toggleCaptions,
      captionsOn,
      hasCaptionControl,
      showVolume,
      showKeyFlash,
      reveal,
    } = options;
    if (event.defaultPrevented) return;
    const target = keyTargetOf(event.target, rootRef.current);
    const noModifier = !event.altKey && !event.ctrlKey && !event.metaKey && !event.isComposing;
    // プレーヤーの中か、何にもフォーカスがないとき（入力欄・メニュー・ほかの要素の中では奪わない）
    const inPlayerScope = target !== 'editable' && target !== 'popup' && target !== 'outside';
    if (noModifier && inPlayerScope) {
      // データ放送が開いている間は、十字キー・決定・戻る・色ボタン・数字をBMLに渡す
      if (bml.open && BML_KEYS.has(event.key) && bml.sendKey(event.key)) {
        event.preventDefault();
        reveal();
        return;
      }
      if ((event.key === 'd' || event.key === 'D') && bml.available) {
        event.preventDefault();
        bml.toggle();
        reveal();
        return;
      }
    }
    const action = decideKey({
      key: event.key,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
      composing: event.isComposing,
      target,
      dataBroadcastOpen: bml.open,
    });
    if (action === null) return;
    const video = videoRef.current;
    switch (action.kind) {
      case 'seek': {
        // −30s・+30sと同じ経路（作り直しが要る位置か、読み込み済みの範囲か）
        seekBy(action.deltaSec);
        const chained = accumulateSeek(
          keySeekRef.current,
          action.deltaSec,
          performance.now(),
          TAP_CHAIN_MS,
        );
        keySeekRef.current = chained;
        showKeyFlash({
          side: action.deltaSec < 0 ? 'left' : 'right',
          text: seekFlashText(chained.sec),
        });
        break;
      }
      case 'togglePlay':
        // ボタンの上のSpaceはdecideKeyが見送っている（ボタン自身の動き）
        showKeyFlash({
          side: 'center',
          text: video !== null && !video.paused ? '一時停止' : '再生',
        });
        togglePlay();
        break;
      case 'volume': {
        if (!showVolume || video === null) return;
        const next = nextVolume(video.volume, video.muted, action.delta);
        setVolume(next);
        showKeyFlash({ side: 'center', text: volumeFlashText(next) });
        break;
      }
      case 'toggleMute':
        showKeyFlash({ side: 'center', text: video?.muted === true ? '消音を解除' : '消音' });
        toggleMute();
        break;
      case 'toggleFullscreen':
        toggleFullscreen();
        break;
      case 'toggleCaptions':
        if (!hasCaptionControl) return;
        showKeyFlash({ side: 'center', text: captionsOn ? '字幕を非表示' : '字幕を表示' });
        toggleCaptions();
        break;
    }
    event.preventDefault();
    reveal();
  };
  useEffect(() => {
    keyHandlerRef.current = handleKey;
  });

  useEffect(() => {
    if (!playing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      keyHandlerRef.current(event);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [playing]);
}
