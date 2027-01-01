/**
 * 折りたたみの1行（Fold）と、長い一覧の「すべて表示」（ShowAll）。設定の画面で使用する。
 *
 * @module
 */
'use client';

import { type ReactNode, useId, useState } from 'react';
import { SHOW_ALL_CLOSE_LABEL, SHOW_ALL_LABEL, showAllRestText } from '../../lib/status-view';
import styles from './Fold.module.css';

/**
 * 折りたたみの1行（見出しと、たたんだままで分かる要約）。押すと中身が開く。
 * 見出しは見出し要素にして、見出しの一覧からも探せる。中身はたたんでも描画したままにする（中の操作の途中の状態を失わない）。
 */
export function Fold({
  title,
  summary,
  summaryTone,
  children,
}: {
  /** 見出し */
  title: string;
  /** たたんだままで分かる要約 */
  summary: ReactNode;
  /** 要約の色。danger＝失敗がある */
  summaryTone?: 'danger';
  /** 開いたときに出す中身 */
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  return (
    <div className={styles.fold}>
      <h2 className={styles.heading}>
        <button
          type="button"
          className={styles.toggle}
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => {
            setOpen((prev) => !prev);
          }}
        >
          <span className={styles.chevron} aria-hidden="true" data-open={open} />
          <b className={styles.title}>{title}</b>
          <span className={styles.summary} data-tone={summaryTone}>
            {summary}
          </span>
        </button>
      </h2>
      <div id={panelId} className={styles.panel} hidden={!open}>
        {children}
      </div>
    </div>
  );
}

/**
 * 長い一覧の「すべて表示」。最初から出す分は呼び出し側が先に置き、残り（rest）をここで開く。
 * 残りの件数は、たたんでいるあいだのボタンに添える。
 */
export function ShowAll({
  restCount,
  children,
}: {
  /** 残りの件数 */
  restCount: number;
  /** 開いたときに出す残りの項目 */
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  if (restCount <= 0) return null;
  return (
    <div className={styles.more}>
      <div id={panelId} hidden={!open}>
        {children}
      </div>
      <button
        type="button"
        className={styles.moreButton}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => {
          setOpen((prev) => !prev);
        }}
      >
        <span className={styles.chevron} aria-hidden="true" data-open={open} />
        {open ? SHOW_ALL_CLOSE_LABEL : SHOW_ALL_LABEL}
        {open ? null : <span className={styles.moreRest}>{showAllRestText(restCount)}</span>}
      </button>
    </div>
  );
}
