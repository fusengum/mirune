/**
 * 番組表の番組の詳細を閉じる部品（閉じるボタン、背景、閉じる処理のフック）。
 *
 * @module
 */

'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect } from 'react';
import styles from './GuideDetail.module.css';

/**
 * 詳細を開いたときにフォーカスがあった要素。閉じたらそこへ戻す。
 * 戻さないと閉じるボタンと一緒にフォーカスが消え、キーボードやリモコンの操作がページの先頭からになる
 */
let opener: HTMLElement | null = null;

/**
 * 選んでいる番組の詳細を閉じる関数を返す（URLの`program`を外し、開いた元へフォーカスを戻す）。
 *
 * @returns 詳細を閉じる関数
 */
export function useCloseDetail(): () => void {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  return useCallback(() => {
    const params = new URLSearchParams(searchParams.toString());
    params.delete('program');
    const query = params.toString();
    const target = opener;
    opener = null;
    if (target?.isConnected === true) target.focus({ preventScroll: true });
    router.replace(query === '' ? pathname : `${pathname}?${query}`, { scroll: false });
  }, [pathname, router, searchParams]);
}

/** 閉じるボタン。Escでも閉じる */
export function GuideDetailClose() {
  const close = useCloseDetail();

  useEffect(() => {
    const active = document.activeElement;
    opener = active instanceof HTMLElement && active !== document.body ? active : null;
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [close]);

  return (
    <button type="button" className={styles.close} onClick={close} aria-label="閉じる">
      <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
        <path
          d="M6 6l12 12M18 6L6 18"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          fill="none"
        />
      </svg>
    </button>
  );
}

/** PCのカードの後ろの暗い背景。押すと閉じる（スマホでは出さない） */
export function GuideDetailBackdrop() {
  const close = useCloseDetail();
  return <div className={styles.backdrop} onClick={close} aria-hidden="true" />;
}
