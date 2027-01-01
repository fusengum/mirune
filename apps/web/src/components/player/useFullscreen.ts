/**
 * 再生画面の全画面の出入りを扱うフック。
 *
 * 対象は文書の根（`document.documentElement`）で、全画面の間は映像の面をCSSで画面いっぱいに置く。文書は
 * 画面の中の移動で替わらないので、全画面のまま次の回へ移れる。iPhoneは画面全体の全画面がないので、
 * 映像だけの全画面（ブラウザの操作部になる）にする。
 *
 * @see docs/design/series-playthrough.md §6.5
 * @module
 */

'use client';

import { type RefObject, useCallback, useEffect, useSyncExternalStore } from 'react';
import type { VideoWithLegacyFullscreen } from '../../lib/player-types';

const subscribe = (onChange: () => void): (() => void) => {
  document.addEventListener('fullscreenchange', onChange);
  return () => {
    document.removeEventListener('fullscreenchange', onChange);
  };
};
const getSnapshot = (): boolean => document.fullscreenElement === document.documentElement;
const getServerSnapshot = (): boolean => false;

/**
 * 全画面の状態と切り替えを返す。再生画面を離れたら全画面も終える。
 *
 * @param videoRef 映像の要素。画面全体の全画面を使えないブラウザ（iPhone）では、映像だけを全画面にする
 * @returns `fullscreen`（全画面か）と`toggleFullscreen`（出入りの切り替え）
 */
export function useFullscreen(videoRef: RefObject<VideoWithLegacyFullscreen | null>) {
  // 移った先の再生画面は、開いたときの全画面の状態から始める
  const fullscreen = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  const toggleFullscreen = useCallback(() => {
    const root = document.documentElement;
    const video = videoRef.current;
    if (document.fullscreenElement !== null) {
      void document.exitFullscreen().catch(() => undefined);
    } else if (typeof root.requestFullscreen === 'function') {
      void root.requestFullscreen().catch(() => undefined);
    } else if (video !== null && typeof video.webkitEnterFullscreen === 'function') {
      video.webkitEnterFullscreen();
    }
  }, [videoRef]);

  // 再生画面を離れたら全画面も終える。ただし次の回へ移るとき（新しい再生画面がすぐ現れる）は残す
  useEffect(
    () => () => {
      setTimeout(() => {
        if (document.querySelector('[data-player-stage]') === null && getSnapshot()) {
          void document.exitFullscreen().catch(() => undefined);
        }
      }, 0);
    },
    [],
  );

  return { fullscreen, toggleFullscreen };
}
