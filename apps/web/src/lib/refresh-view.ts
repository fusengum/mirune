/**
 * 画面の情報を、サーバーから取り直すフック。再生画面ではほかの画面のキャッシュを捨てない。
 *
 * @module
 */
'use client';

import { useRouter } from 'next/navigation';
import { useCallback } from 'react';

/**
 * 画面の情報を取り直すときの行き先。再生画面では今のURL（replaceで取り直す）、ほかの画面ではnull（`router.refresh()`）。
 * `router.refresh()`はルーターのキャッシュをすべて捨てるため、再生画面で呼ぶと、戻ったときに番組の詳細の窓が
 * 元の画面に重ならず、ページを読み込み直して1枚の画面で開き直す。replaceは今の画面だけを取り直し、ほかは残す
 *
 * @param pathname いまのパス
 * @param search いまのクエリ（`?`付き、または空）
 * @returns 取り直すURL。`router.refresh()`でよいときはnull
 */
export function refreshInPlaceUrl(pathname: string, search: string): string | null {
  if (!pathname.startsWith('/watch/')) return null;
  return search === '' || search === '?'
    ? pathname
    : `${pathname}${search.startsWith('?') ? '' : '?'}${search}`;
}

/**
 * 今の画面の情報を、サーバーから取り直す（再生画面ではほかの画面のキャッシュを捨てない）
 *
 * @returns 取り直す関数
 */
export function useRefreshView(): () => void {
  const router = useRouter();
  return useCallback(() => {
    const url = refreshInPlaceUrl(window.location.pathname, window.location.search);
    if (url === null) router.refresh();
    else router.replace(url, { scroll: false });
  }, [router]);
}
