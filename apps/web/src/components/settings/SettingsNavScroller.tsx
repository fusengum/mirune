/**
 * 設定の目次の外枠。横に送った位置を、ページを替えても保つ。
 *
 * @module
 */

'use client';

import { type ReactNode, useLayoutEffect, useRef } from 'react';
import styles from './Settings.module.css';

/** 横にスクロールした位置を、ページを替えても保つためのキー（タブの間のみ。sessionStorage） */
const SCROLL_KEY = 'mirune.settingsNavScroll';

function readScroll(): number | null {
  try {
    const value = Number(window.sessionStorage.getItem(SCROLL_KEY));
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function writeScroll(value: number): void {
  try {
    window.sessionStorage.setItem(SCROLL_KEY, String(Math.round(value)));
  } catch {
    // 保存できない（プライベートブラウズなど）ときは、毎回選んだ項目が見える位置に戻すだけ
  }
}

/**
 * 設定の目次の外枠を表示する。狭い画面（720px以下）では目次が横に並んでスクロールできるので、設定のページは
 * それぞれ描き直されても、前のページでスクロールした位置に戻す。そのうえで、選んでいる項目が
 * 見えていなければ、見える位置までスクロールする（ページの縦の位置は動かさない）。
 */
export function SettingsNavScroller({
  label,
  children,
}: {
  /** 目次の名前（読み上げに使う） */
  label: string;
  /** 目次の項目 */
  children: ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    const nav = ref.current;
    if (nav === null || nav.scrollWidth <= nav.clientWidth) return;
    const saved = readScroll();
    if (saved !== null) nav.scrollLeft = saved;
    const current = nav.querySelector<HTMLElement>('[aria-current="page"]');
    if (current === null) return;
    const box = nav.getBoundingClientRect();
    const item = current.getBoundingClientRect();
    const left = item.left - box.left + nav.scrollLeft;
    const right = left + item.width;
    if (left < nav.scrollLeft) nav.scrollLeft = left;
    else if (right > nav.scrollLeft + nav.clientWidth) nav.scrollLeft = right - nav.clientWidth;
  }, []);

  return (
    <nav
      ref={ref}
      className={styles.nav}
      data-view-transition="settings-nav"
      aria-label={label}
      onScroll={(event) => {
        writeScroll(event.currentTarget.scrollLeft);
      }}
    >
      {children}
    </nav>
  );
}
