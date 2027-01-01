/**
 * イマーシブのホームの上のメニューの色を、スクロールで切り替える（`HeaderTone`）。
 *
 * @see docs/design/immersive-mode.md §13.2
 * @module
 */

'use client';

import { useEffect } from 'react';

/** この距離（px）を超えて送ったら、上のメニューの背景を暗くする */
const SCROLLED_AFTER = 40;

/**
 * イマーシブのホームの上のメニュー：スクロールすると、背景が透明から暗く変わる。
 * 状態を持たず、メニューの`data-scrolled`を直接書き換える（送るたびに再描画しない）。見た目はAppShell.module.cssの
 * `[data-over-hero]`が決める。ホーム以外の画面では置かない（そちらは最初から暗い）
 */
export function HeaderTone() {
  useEffect(() => {
    const header = document.querySelector<HTMLElement>('[data-over-hero]');
    if (header === null) return;
    const update = () => {
      header.dataset.scrolled = String(window.scrollY > SCROLLED_AFTER);
    };
    update();
    window.addEventListener('scroll', update, { passive: true });
    return () => {
      window.removeEventListener('scroll', update);
    };
  }, []);
  return null;
}
