/**
 * 新しいバージョンの配備を検知して、画面を読み込み直す（画面には何も出さない）。AppShellの外で全画面に置く。
 *
 * `GET /api/version`の`build`を、読み込んだときのビルドと比べる。
 *
 * @see docs/design/pwa.md §4.1
 * @module
 */

'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useRef } from 'react';
import { APP_BUILD, UPDATE_CHECK_MS, canReloadNow, isNewBuild } from '../lib/app-update';

/**
 * サーバーのビルドの識別子を取得する。
 *
 * @returns ビルドの識別子。読めなければnull
 */
async function fetchServerBuild(): Promise<string | null> {
  try {
    const response = await fetch('/api/version', { cache: 'no-store' });
    if (!response.ok) return null;
    const body = (await response.json()) as { build?: unknown };
    return typeof body.build === 'string' ? body.build : null;
  } catch {
    return null;
  }
}

/**
 * 新しいバージョンが配備されたら、画面を読み込み直す（画面には何も出さない）。
 * 読み込み直すのは、アプリに戻ってきたとき（見えるようになったとき）と、次に画面を移動したとき。
 * 開いて見ている最中には読み込み直さない。再生画面では、再生を止めないよう画面を離れるまで待つ
 */
export function AppUpdateWatcher() {
  const pathname = usePathname();
  const pathnameRef = useRef(pathname);
  const pendingRef = useRef(false);

  useEffect(() => {
    pathnameRef.current = pathname;
    if (pendingRef.current && canReloadNow(pathname)) window.location.reload();
  }, [pathname]);

  useEffect(() => {
    if (process.env.NODE_ENV !== 'production') return;
    let cancelled = false;
    const check = async (reloadIfNew: boolean) => {
      if (pendingRef.current) return;
      const server = await fetchServerBuild();
      if (cancelled || !isNewBuild(server, APP_BUILD)) return;
      pendingRef.current = true;
      if (reloadIfNew && canReloadNow(pathnameRef.current)) window.location.reload();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void check(true);
    };
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void check(false);
    }, UPDATE_CHECK_MS);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  return null;
}
