/**
 * アプリの中の画面の移動を記録する。再生画面の戻る先に使う。
 *
 * @see docs/design/layout.md
 * @module
 */

'use client';

import { usePathname, useSearchParams } from 'next/navigation';
import { useLayoutEffect } from 'react';
import {
  NAV_COOKIE,
  NAV_STORAGE_KEY,
  type NavState,
  isWatchPath,
  recordNav,
} from '../lib/watch-back-nav';

/** 記録を書いたあとに知らせる（戻る先を読む部品が読み直す） */
export const NAV_EVENT = 'mirune-nav';

/**
 * 保存した移動の記録を読む。
 *
 * @returns 記録の文字列。なければnull
 */
export function readNavRaw(): string | null {
  try {
    return sessionStorage.getItem(NAV_STORAGE_KEY);
  } catch {
    return null;
  }
}

/**
 * 保存した移動の記録を読み取る。
 *
 * @param raw `readNavRaw`の文字列
 * @returns 移動の記録。読めなければnull
 */
export function parseNav(raw: string | null): NavState | null {
  try {
    return raw === null ? null : (JSON.parse(raw) as NavState);
  } catch {
    return null;
  }
}

/**
 * アプリの中の画面の移動を覚える（再生画面の戻る先用）。
 * 再生画面でないURLを「再生画面より前の最後の画面」として残す。何も描かない
 */
export function NavTracker() {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  useLayoutEffect(() => {
    const url = search === '' ? pathname : `${pathname}?${search}`;
    const next = recordNav(parseNav(readNavRaw()), pathname, url);
    try {
      sessionStorage.setItem(NAV_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // 保存できない環境では、既定の戻る先になる
    }
    window.dispatchEvent(new Event(NAV_EVENT));
    if (!isWatchPath(pathname)) {
      document.cookie = `${NAV_COOKIE}=${encodeURIComponent(url)}; path=/; SameSite=Lax`;
    }
  }, [pathname, search]);
  return null;
}
