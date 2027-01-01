/**
 * イマーシブの上のメニューの検索ボタンと、押すと開く検索欄（`SearchLauncher`）。
 *
 * @see docs/design/immersive-mode.md §3.7、§11
 * @module
 */

'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { immersiveSearchHref } from '../../lib/immersive-list';
import { SEARCH_PLACEHOLDER } from '../../lib/search-messages';
import styles from './SearchLauncher.module.css';

const FOCUSABLE = 'a[href], button:not([disabled]):not([tabindex="-1"]), input:not([disabled])';

/**
 * イマーシブの上のメニューの右の虫めがね。押すと、画面の中央に検索欄が下から現れる（形を変えてつながる遷移は付けない）。入力して決定すると、通常の表示の検索の結果へ移動する。
 * Escと背景の選択で閉じ、閉じるとボタンへ戻る。開いている間は、フォーカスが欄・「検索」・条件の指定のリンクの間を巡る。
 * 候補は出さない（候補を返す既存のAPIがない）。JavaScriptが働かないときや、押す前に別の操作（新しいタブなど）をしたときは、
 * ふつうのリンクとして検索の画面へ移動する。検索の画面そのものでは、欄が画面にあるので広げない。
 */
export function SearchLauncher({
  className,
  onSearchPage,
}: {
  /** ボタンの見た目（上のメニューの丸いボタン） */
  className: string;
  /** いま検索の画面を開いているか。開いているときは欄を広げない */
  onSearchPage: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [moving, setMoving] = useState(false);
  const trigger = useRef<HTMLAnchorElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(false);

  const close = () => {
    setOpen(false);
  };

  useEffect(() => {
    if (open) {
      input.current?.focus();
      wasOpen.current = true;
    } else if (wasOpen.current) {
      wasOpen.current = false;
      trigger.current?.focus();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const keepFocusInside = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab' || dialog.current === null) return;
    const items = [...dialog.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
    const first = items[0];
    const last = items[items.length - 1];
    if (first === undefined || last === undefined) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const label = '検索';
  const icon = (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4" />
    </svg>
  );

  if (onSearchPage) {
    return (
      <Link href="/search" className={className} aria-label={label} aria-current="page">
        {icon}
      </Link>
    );
  }
  return (
    <>
      {open ? (
        // 広げている間も場所は空けておく（上のメニューの右の丸が動かない）
        <span className={className} aria-hidden="true" />
      ) : (
        <Link
          ref={trigger}
          href="/search"
          className={className}
          aria-label={label}
          aria-haspopup="dialog"
          onClick={(event) => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
            event.preventDefault();
            setQuery('');
            setOpen(true);
          }}
        >
          {icon}
        </Link>
      )}
      {open
        ? createPortal(
            <div
              ref={dialog}
              className={styles.layer}
              role="dialog"
              aria-modal="true"
              aria-label={label}
              onKeyDown={keepFocusInside}
            >
              <button
                type="button"
                className={styles.scrim}
                tabIndex={-1}
                aria-label="検索を閉じる"
                onClick={close}
              />
              <form
                className={styles.panel}
                role="search"
                action="/search"
                method="get"
                aria-busy={moving}
                onSubmit={(event) => {
                  event.preventDefault();
                  // 移動が終わるまで開いたままにする（移動した先の画面で、この部品ごと作り直される）
                  setMoving(true);
                  router.push(immersiveSearchHref(query));
                }}
              >
                <div className={styles.field}>
                  {icon}
                  <label className="visually-hidden" htmlFor="immersive-search-q">
                    キーワード
                  </label>
                  <input
                    ref={input}
                    id="immersive-search-q"
                    className={styles.input}
                    type="search"
                    name="q"
                    value={query}
                    onChange={(event) => {
                      setQuery(event.target.value);
                    }}
                    placeholder={SEARCH_PLACEHOLDER}
                    maxLength={200}
                    autoComplete="off"
                    enterKeyHint="search"
                  />
                  <button type="submit" className={styles.submit}>
                    検索
                  </button>
                </div>
                <p className={styles.hint}>
                  <Link href="/search" className={styles.more} onClick={close}>
                    条件を指定して検索
                  </Link>
                </p>
              </form>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
