/**
 * 行の「…」のメニュー（毎回残す・番組の詳細・おすすめに出さない）。おすすめの画面の行で使用する。
 *
 * @module
 */
'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import {
  HIDDEN_FAILED,
  MENU_ALWAYS_KEEP,
  MENU_ALWAYS_KEEP_OFF,
  MENU_DETAIL,
  MENU_HIDE,
  MORE_ACTIONS,
  recommendDetailHref,
} from '../lib/recommend-messages';
import { alwaysKeepMessageFor } from '../lib/series-messages';
import { HIDDEN_EVENT } from './HiddenRecommendations';
import styles from './Recommend.module.css';

/**
 * 行の「…」（docs/design/recommendations.md §9.1の7）。PCはボタンの下のその場のメニュー、スマホは下からのシート。
 * 中は、シリーズのある番組の「毎回残す」（付いていれば「毎回残すのをやめる」）と、「番組の詳細」（今の画面の上に開く）。
 * 描く場所はbody（動きのある親要素の中で、位置が狂わないように）。
 */
export function RowMenu({
  programId,
  alwaysKeep,
  detail,
  hide = false,
}: {
  /** 操作の相手の番組（「毎回残す」は、その番組のシリーズに付く） */
  programId: number;
  /** 「毎回残す」の状態。シリーズのない番組はnull（項目を出さない） */
  alwaysKeep: boolean | null;
  /** 「番組の詳細」を出す（よく見るのシリーズの行は出さない） */
  detail: boolean;
  /** 「おすすめに出さない」を出す（おすすめの段の行のみ） */
  hide?: boolean;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState<CSSProperties | null>(null);
  const [error, setError] = useState<string | null>(null);
  const open = pos !== null;

  const close = useCallback(() => {
    setPos(null);
    buttonRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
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

  const toggleAlwaysKeep = async () => {
    try {
      const response = await fetch(`/api/programs/${programId}/always-keep`, {
        method: alwaysKeep === true ? 'DELETE' : 'PUT',
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        setError(alwaysKeepMessageFor(body?.error));
        return;
      }
      setPos(null);
      router.refresh();
    } catch {
      setError(alwaysKeepMessageFor(undefined));
    }
  };

  const hideSeries = async () => {
    try {
      const response = await fetch('/api/recommendations/hidden', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ programId }),
      });
      if (!response.ok) {
        setError(HIDDEN_FAILED);
        return;
      }
      const hidden = (await response.json()) as { id: number; name: string };
      setPos(null);
      window.dispatchEvent(new CustomEvent(HIDDEN_EVENT, { detail: hidden }));
      router.refresh();
    } catch {
      setError(HIDDEN_FAILED);
    }
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={styles.moreButton}
        aria-label={MORE_ACTIONS}
        title={MORE_ACTIONS}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          const rect = buttonRef.current?.getBoundingClientRect();
          setError(null);
          setPos(
            rect === undefined
              ? {}
              : ({
                  '--menu-top': `${rect.bottom + 4}px`,
                  '--menu-right': `${Math.max(8, window.innerWidth - rect.right)}px`,
                } as CSSProperties),
          );
        }}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
          <circle cx="5" cy="12" r="2" />
          <circle cx="12" cy="12" r="2" />
          <circle cx="19" cy="12" r="2" />
        </svg>
      </button>
      {open
        ? createPortal(
            <>
              <div className={styles.menuBackdrop} onClick={close} aria-hidden="true" />
              <div className={styles.menu} style={pos} role="menu" aria-label={MORE_ACTIONS}>
                <div className={styles.handle} />
                {alwaysKeep === null ? null : (
                  <button
                    type="button"
                    role="menuitem"
                    className={styles.menuItem}
                    onClick={() => {
                      void toggleAlwaysKeep();
                    }}
                  >
                    {alwaysKeep ? MENU_ALWAYS_KEEP_OFF : MENU_ALWAYS_KEEP}
                  </button>
                )}
                {detail ? (
                  <Link
                    href={recommendDetailHref(pathname, programId)}
                    scroll={false}
                    role="menuitem"
                    className={styles.menuItem}
                    onClick={close}
                  >
                    {MENU_DETAIL}
                  </Link>
                ) : null}
                {hide ? (
                  <button
                    type="button"
                    role="menuitem"
                    className={styles.menuItem}
                    onClick={() => {
                      void hideSeries();
                    }}
                  >
                    {MENU_HIDE}
                  </button>
                ) : null}
                {error === null ? null : (
                  <p role="alert" className={styles.error}>
                    {error}
                  </p>
                )}
              </div>
            </>,
            document.body,
          )
        : null}
    </>
  );
}
