/**
 * 画面の切り替わり（ページの移動）の短いフェード。
 *
 * @see docs/design/motion.md §2
 * @module
 */

'use client';

import { usePathname } from 'next/navigation';
import { type ReactNode, ViewTransition, useSyncExternalStore } from 'react';

/**
 * 値が変わらないので、購読は何もしない（解除も何もしない）。
 *
 * @returns 何もしない解除関数
 */
const subscribeNothing = () => unsubscribeNothing;
const unsubscribeNothing = () => undefined;
/**
 * ブラウザで描き終わったかを返す。
 *
 * @returns 描き終わったあとtrue（サーバーと、ブラウザの最初の描画ではfalse）
 */
const useHydrated = () =>
  useSyncExternalStore(
    subscribeNothing,
    () => true,
    () => false,
  );

/**
 * 画面の切り替わり（ページの移動）の短いフェード。
 * ReactのViewTransitionが、画面の移動（Next.jsのrouterのtransition）で中身が入れ替わるときに
 * `document.startViewTransition`を呼び、`styles/motion.css`の`::view-transition-*(*.page)`の動きになる。
 * View Transitionsのないブラウザでは何もしない（そのまま切り替わる）。動きを減らす設定はCSS側で時間を0にする。
 * - 最初の描画（読み込み直後）では動かさない。描き終わる前に始まる切り替えがブラウザに拒まれて
 *   （InvalidStateError）コンソールに出るのを避けるため、描いたあとに有効にする。
 * - 再生画面（/watch）へ入るときも動かさない（映像の出だしと操作バーの使い心地を変えないため）。
 */
export function PageTransition({
  children,
}: {
  /** フェードで切り替える画面の中身 */
  children: ReactNode;
}) {
  const pathname = usePathname();
  const hydrated = useHydrated();
  const animate = hydrated && !pathname.startsWith('/watch/');
  return <ViewTransition default={animate ? 'page' : 'none'}>{children}</ViewTransition>;
}
