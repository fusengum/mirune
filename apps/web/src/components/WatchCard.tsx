/**
 * 再生画面の、映像の下の番組のカード（`WatchCard`）。
 *
 * @see docs/design/playback.md
 * @module
 */

'use client';

import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import styles from './WatchCard.module.css';

/**
 * 再生画面の、映像の下の番組のカード。
 * 上から番組名・印・案内、番組の内容（数行まで）、「もっと見る」、「残す」「ダウンロード」の操作の行、録画がない区間の文。
 * 「もっと見る」で番組の内容の全部と番組情報（詳しい内容、ジャンル、映像、音声など）を開く。
 * 広さにかかわらず、畳んで始める（番組情報が縦に長くなるため）。
 * 開いているかは画面の中だけで覚える。
 */
export function WatchCard({
  head,
  description,
  details,
  actions,
  footer,
}: {
  /** 番組名、印、案内 */
  head: ReactNode;
  /** 番組の内容（説明）。なければnull */
  description: string | null;
  /** 開いたときに続けて出す番組情報。なければnull */
  details: ReactNode | null;
  /** 説明の下に出す操作の行（「残す」「ダウンロード」など） */
  actions: ReactNode;
  /** 畳んでいても見せる、録画がない区間の文など */
  footer: ReactNode | null;
}) {
  const [open, setOpen] = useState(false);
  // 説明が3行に収まらないか（畳んだときにだけ測る）。番組情報がなくても、説明が長ければ開ける
  const [clipped, setClipped] = useState(false);
  const descriptionRef = useRef<HTMLParagraphElement>(null);
  const detailsId = useId();

  useEffect(() => {
    const element = descriptionRef.current;
    if (element === null || open) return;
    const measure = () => {
      setClipped(element.scrollHeight > element.clientHeight + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [open, description]);

  const expandable = details !== null || clipped;

  return (
    <section className={styles.frame} aria-label="番組">
      <div className={styles.card}>
        {/* 左の部分（番組名、説明、番組情報）。カードが広いとき（映像の下に回ったとき）は、操作をこの右に置く */}
        <div className={styles.body}>
          {head}
          {description === null ? null : (
            <p
              ref={descriptionRef}
              className={`${styles.description} ${open ? '' : styles.clamped}`}
            >
              {description}
            </p>
          )}
          {details === null ? null : (
            <div id={detailsId} className={styles.details} hidden={!open}>
              <h2 className={styles.sub}>番組情報</h2>
              {details}
            </div>
          )}
          {expandable ? (
            <button
              type="button"
              className={styles.toggle}
              aria-expanded={open}
              {...(details === null ? {} : { 'aria-controls': detailsId })}
              onClick={() => {
                setOpen((value) => !value);
              }}
            >
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                className={open ? styles.chevronUp : ''}
              >
                <path d="M6 9l6 6 6-6" />
              </svg>
              {open ? '閉じる' : details === null ? '説明をすべて表示' : '番組情報を表示'}
            </button>
          ) : null}
        </div>
        <div className={styles.actions}>{actions}</div>
        {footer === null ? null : <div className={styles.footer}>{footer}</div>}
      </div>
    </section>
  );
}
