/**
 * 番組表の日付の切り替え。PCはタブ、スマホはメニュー。
 *
 * @module
 */

'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { GlideBackground } from './Glide';
import styles from './GuideDateNav.module.css';

/** 日付の切り替えの1項目 */
export interface GuideDayLink {
  /** 放送日（`YYYY-MM-DD`） */
  day: string;
  /** `11/5（木）`、今日は`11/6（金）今日` */
  label: string;
  /** 開く番組表のURL */
  href: string;
  /** いま開いている日 */
  current: boolean;
}

/**
 * 日付の切り替え。PCは日付のタブ（横にスクロールでき、選んでいる日が見える位置に送る）、
 * スマホは「11/5（木） ▾」のボタンから日付の一覧を開く。
 */
export function GuideDateNav({
  days,
}: {
  /** 切り替えられる日付のリンク（表示する順） */
  days: GuideDayLink[];
}) {
  const strip = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const current = days.find((d) => d.current);

  useEffect(() => {
    const container = strip.current;
    if (container === null) return;
    const tab = container.querySelector<HTMLElement>('[aria-current="date"]');
    if (tab === null) return;
    container.scrollLeft = tab.offsetLeft - (container.clientWidth - tab.offsetWidth) / 2;
  }, []);

  // マウスのホイール（縦）でも日付のタブを横に動かせるようにする
  useEffect(() => {
    const container = strip.current;
    if (container === null) return;
    const onWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      container.scrollLeft += event.deltaY;
      event.preventDefault();
    };
    container.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      container.removeEventListener('wheel', onWheel);
    };
  }, []);

  // 端で日付が途中で切れて見えないよう、まだ先がある側をぼかす（CSSの`data-more`）
  useEffect(() => {
    const container = strip.current;
    if (container === null) return;
    const update = () => {
      const start = container.scrollLeft > 1;
      const end = container.scrollLeft + container.clientWidth < container.scrollWidth - 1;
      container.dataset.more = start && end ? 'both' : start ? 'start' : end ? 'end' : 'none';
    };
    update();
    container.addEventListener('scroll', update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(container);
    return () => {
      container.removeEventListener('scroll', update);
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('keydown', close);
    };
  }, [open]);

  return (
    <>
      <div ref={strip} className={styles.tabs} role="navigation" aria-label="日付">
        {days.map((d) => (
          <Link
            key={d.day}
            href={d.href}
            prefetch={false}
            scroll={false}
            className={styles.tab}
            {...(d.current ? { 'aria-current': 'date' as const } : {})}
          >
            {d.current ? <GlideBackground name="guide-date-glide" /> : null}
            {d.label}
          </Link>
        ))}
      </div>

      <div className={styles.menu}>
        <button
          type="button"
          className={styles.menuButton}
          aria-expanded={open}
          aria-haspopup="true"
          onClick={() => {
            setOpen((value) => !value);
          }}
        >
          {current?.label ?? '日付'} ▾
        </button>
        {open ? (
          <ul className={styles.menuList} aria-label="日付">
            {days
              .slice()
              .reverse()
              .map((d) => (
                <li key={d.day}>
                  <Link
                    href={d.href}
                    prefetch={false}
                    scroll={false}
                    className={styles.menuItem}
                    onClick={() => {
                      setOpen(false);
                    }}
                    {...(d.current ? { 'aria-current': 'date' as const } : {})}
                  >
                    {d.label}
                  </Link>
                </li>
              ))}
          </ul>
        ) : null}
      </div>
    </>
  );
}
