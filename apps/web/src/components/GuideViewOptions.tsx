/**
 * 番組表の「表に表示する局」「局の列の幅」「ジャンルの色」の入れ物。スマホでは下からのシートに入れる。
 *
 * @see docs/design/guide.md §10.4
 * @module
 */

'use client';

import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import {
  GUIDE_OPTIONS_CLOSE,
  GUIDE_OPTIONS_LABEL,
  GUIDE_SCOPE_LABEL,
  GUIDE_WIDTH_LABEL,
} from '../lib/guide-scope';
import styles from './GuideViewOptions.module.css';

/**
 * 番組表の「表に表示する局」と「ジャンルの色」を置く場所。
 * PCは局の範囲を種別のタブの右、凡例をその下の段に並べる（この部品は何も囲まないのと同じ）。
 * スマホは、表の上を題と種別の2段にするため、題の段の「…」のボタンから開く
 * 下からのシートに入れる。シートは閉じていても描いたままにする（凡例の絞り込みの状態を持ち続けるため）。
 */
export function GuideViewOptions({
  filter,
  width,
  legend,
}: {
  /** 局の範囲の切り替え（GuideChannelFilter） */
  filter: ReactNode;
  /** 局の列の幅の切り替え（GuideWidthFilter）。PCでも名前を添える */
  width: ReactNode;
  /** ジャンルの色の凡例（GuideGenreLegend） */
  legend: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  const close = useCallback(() => {
    setOpen(false);
    buttonRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      close();
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open, close]);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={styles.button}
        aria-label={GUIDE_OPTIONS_LABEL}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setOpen(true);
        }}
      >
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <circle cx="5" cy="12" r="1.8" />
          <circle cx="12" cy="12" r="1.8" />
          <circle cx="19" cy="12" r="1.8" />
        </svg>
      </button>
      {open ? <div className={styles.backdrop} onClick={close} aria-hidden="true" /> : null}
      <div
        className={styles.sheet}
        data-open={open}
        // スマホで開いているあいだだけダイアログとして読み上げる。PCではただの並び
        {...(open ? { role: 'dialog', 'aria-modal': true, 'aria-label': GUIDE_OPTIONS_LABEL } : {})}
      >
        <div className={styles.handle} />
        <div className={styles.sheetHead}>
          <h2 className={styles.sheetTitle}>{GUIDE_OPTIONS_LABEL}</h2>
          <button ref={closeRef} type="button" className={styles.close} onClick={close}>
            {GUIDE_OPTIONS_CLOSE}
          </button>
        </div>
        <div className={styles.filter}>
          <span className={styles.filterLabel}>{GUIDE_SCOPE_LABEL}</span>
          {filter}
        </div>
        <div className={styles.filter}>
          <span className={`${styles.filterLabel} ${styles.filterLabelWide}`}>
            {GUIDE_WIDTH_LABEL}
          </span>
          {width}
        </div>
        {legend}
      </div>
    </>
  );
}
