/**
 * 再生画面（`/watch/{id}`）の「戻る」の行き先を決めるフック。
 *
 * @see docs/design/playback.md
 * @module
 */
'use client';

import { useRouter } from 'next/navigation';
import { type MouseEventHandler, useSyncExternalStore } from 'react';
import { type BackPathTarget, resolveWatchBack } from '../lib/watch-back-nav';
import { NAV_EVENT, parseNav, readNavRaw } from './NavTracker';

const noop: MouseEventHandler<HTMLAnchorElement> = () => undefined;

const subscribeNav = (notify: () => void) => {
  window.addEventListener(NAV_EVENT, notify);
  return () => {
    window.removeEventListener(NAV_EVENT, notify);
  };
};

/** 再生画面の戻る先（hrefとラベル）と、クリックの動作 */
export interface WatchBack extends BackPathTarget {
  /** 通常のクリックのときだけ`router.back()`にする。それ以外（中クリックなど）はhrefのまま */
  onClick: MouseEventHandler<HTMLAnchorElement>;
}

/**
 * 再生画面の戻る先。サーバーが描いた`initial`（cookieから）で始め、
 * 描いたあとはこのタブの記録で決める。記録がない・表にない画面のときは`fallback`（?from=と録画一覧）
 *
 * @param initial - サーバーが描いた戻る先（cookieから）
 * @param fallback - 記録がないときの戻る先
 * @returns 戻る先とクリックの動作
 */
export function useWatchBack(initial: BackPathTarget, fallback: BackPathTarget): WatchBack {
  const router = useRouter();
  // 記録が書かれるたびに読み直す（同じ部品のまま別の再生画面へ移ることがある）。サーバーと最初の描画はundefined
  const raw = useSyncExternalStore(subscribeNav, readNavRaw, () => undefined);
  const resolved = raw === undefined ? undefined : resolveWatchBack(parseNav(raw));
  if (resolved === undefined) return { ...initial, onClick: noop };
  if (resolved === null) return { ...fallback, onClick: noop };
  return {
    ...resolved.target,
    onClick:
      resolved.kind === 'back'
        ? (e) => {
            if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            router.back();
          }
        : noop,
  };
}
