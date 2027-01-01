/**
 * 「字幕から探す」のカードで場面を押したときの移動のフック（再生画面）。
 *
 * @see docs/design/caption-search.md §6.3
 * @module
 */

'use client';

import { type RefObject, useEffect, useRef } from 'react';
import { SCENE_JUMP_EVENT } from '../../lib/scene-jump';

/**
 * 「字幕から探す」のカードで場面を押したとき、再生中ならその位置へ移り（CMの「スキップ」と同じ移動の経路）、
 * 再生前・止まっているときはその位置から再生を始める（押したことが再生のシグナル）。
 *
 * @param input 再生中か、移動と開始の関数、開始位置を渡す参照
 */
export function useSceneJump({
  playing,
  seekTo,
  start,
  resumeAtRef,
}: {
  /** 再生中か */
  playing: boolean;
  /** タイムラインの秒へ移動する */
  seekTo: (lineSec: number) => void;
  /** 再生を始める */
  start: () => void;
  /** 再生を始めるときの位置（タイムラインの秒） */
  resumeAtRef: RefObject<number>;
}): void {
  // 最新の関数・状態を、イベントの購読を張り直さずに読む
  const latest = useRef({ playing, seekTo, start });
  useEffect(() => {
    latest.current = { playing, seekTo, start };
  });
  useEffect(() => {
    const onJump = (event: Event): void => {
      const sec = (event as CustomEvent<number>).detail;
      if (!Number.isFinite(sec)) return;
      if (latest.current.playing) {
        latest.current.seekTo(sec);
        return;
      }
      resumeAtRef.current = sec;
      latest.current.start();
    };
    window.addEventListener(SCENE_JUMP_EVENT, onJump);
    return () => {
      window.removeEventListener(SCENE_JUMP_EVENT, onJump);
    };
  }, [resumeAtRef]);
}
