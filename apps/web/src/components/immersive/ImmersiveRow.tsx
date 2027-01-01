/**
 * ホームの横に流れる1行（`ImmersiveRow`）。
 *
 * @see docs/design/immersive-mode.md §15
 * @module
 */

'use client';

import { type KeyboardEvent, type ReactNode, useRef } from 'react';
import styles from './ImmersiveHome.module.css';

const prefersReducedMotion = (): boolean =>
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * ホームの横に流れる1行。
 * PCは行に重ねると左右の送りの矢印が出る。スマホは横スワイプ（CSSのscroll-snap）。
 * キーボードは、行の中を左右の矢印のキーで1枚ずつ移動する（Tabでも移動できる）
 */
export function ImmersiveRow({
  title,
  wide,
  children,
}: {
  /** 行の名前。矢印のボタンと一覧の読み上げの名前に使う */
  title: string;
  /** 横長のカードにするか */
  wide: boolean;
  /** 行に並べるカード（`li`） */
  children: ReactNode;
}) {
  const list = useRef<HTMLUListElement>(null);

  const slide = (direction: -1 | 1) => {
    const el = list.current;
    if (el === null) return;
    el.scrollBy({
      left: direction * el.clientWidth * 0.8,
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const links = [...event.currentTarget.querySelectorAll<HTMLAnchorElement>('a')];
    const index = links.indexOf(document.activeElement as HTMLAnchorElement);
    const next = links[index + (event.key === 'ArrowRight' ? 1 : -1)];
    if (index < 0 || next === undefined) return;
    event.preventDefault();
    next.focus();
  };

  return (
    <div className={styles.wrap}>
      <button
        type="button"
        className={`${styles.arrow} ${styles.arrowPrev}`}
        aria-label={`${title}の前の番組を表示する`}
        tabIndex={-1}
        onClick={() => {
          slide(-1);
        }}
      >
        <svg
          width="22"
          height="22"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M15 5l-7 7 7 7" />
        </svg>
      </button>
      <ul
        ref={list}
        className={styles.cards}
        data-wide={wide ? '' : undefined}
        aria-label={title}
        onKeyDown={onKeyDown}
      >
        {children}
      </ul>
      <button
        type="button"
        className={`${styles.arrow} ${styles.arrowNext}`}
        aria-label={`${title}の次の番組を表示する`}
        tabIndex={-1}
        onClick={() => {
          slide(1);
        }}
      >
        <svg
          width="22"
          height="22"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M9 5l7 7-7 7" />
        </svg>
      </button>
    </div>
  );
}
