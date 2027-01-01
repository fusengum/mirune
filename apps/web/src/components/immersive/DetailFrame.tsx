/**
 * イマーシブの番組の詳細の外枠（`DetailFrame`）。
 *
 * 番組の詳細の画面（イマーシブ）で、アドレスを直接開いたときの1枚の画面と、開いていた画面に重なる窓の両方を作る。
 *
 * @see docs/design/immersive-mode.md §13.2
 * @module
 */

'use client';

import { usePathname, useRouter } from 'next/navigation';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import styles from './DetailFrame.module.css';

const BACK_LABEL = '戻る';
const CLOSE_LABEL = '閉じる';
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select, textarea';

/**
 * イマーシブの番組の詳細の外枠。
 * - `overlay`なし：1枚の画面（アドレスを直接開いた・再読み込みしたとき）。上に「戻る」。下に開いていた画面がないので、
 *   後ろに番組の絵（`backdrop`）をぼかして暗く敷く（絵がなければ暗い背景のみ）。
 * - `overlay`あり：開いていた画面の上に重なる窓（PCは幅880px、スマホは下から上がるシート）。
 *   Esc・背景・閉じるボタンで、履歴を戻って閉じる（開く前の画面とスクロールの位置は、下に残っているのでそのまま）。
 *   窓の中にフォーカスを閉じ込め、閉じたら開いたリンクへ戻す。開いている間は下の画面をスクロールさせない。
 *   窓の中で同じシリーズの回へ移動すると、中身だけ入れ替わる（外枠は残り、先頭へ戻す）。
 * 閉じる動きの時間はCSSの`--motion-slow`で、動きを減らす設定では0になり、すぐに閉じる
 */
export function DetailFrame({
  children,
  overlay = false,
  backdrop = null,
}: {
  /** 窓の中身（番組の詳細） */
  children: ReactNode;
  /** 開いていた画面に重なる窓として出すか。falseなら1枚の画面にする */
  overlay?: boolean;
  /** 1枚の画面の後ろに敷く番組の絵のURL */
  backdrop?: string | null;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const sheet = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [closing, setClosing] = useState(false);

  const leave = useCallback(() => {
    if (overlay || window.history.length > 1) router.back();
    else router.push('/');
  }, [overlay, router]);

  const close = useCallback(() => {
    if (closing) return;
    setClosing(true);
    const duration = sheet.current
      ? Number.parseFloat(getComputedStyle(sheet.current).transitionDuration) * 1000
      : 0;
    window.setTimeout(leave, Number.isFinite(duration) ? duration : 0);
  }, [closing, leave]);

  // 窓の中身が入れ替わったら先頭へ
  useEffect(() => {
    scroller.current?.scrollTo(0, 0);
    sheet.current?.scrollTo(0, 0);
  }, [pathname]);

  // 窓を開いている間：開いたリンクを覚えて窓へフォーカスし、閉じたら戻す。下の画面は動かさない
  useEffect(() => {
    if (!overlay) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    sheet.current?.focus({ preventScroll: true });
    return () => {
      document.body.style.overflow = overflow;
      if (opener?.isConnected === true) opener.focus({ preventScroll: true });
    };
  }, [overlay]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') {
        close();
        return;
      }
      if (!overlay || event.key !== 'Tab' || sheet.current === null) return;
      // 窓から開いた確認（bodyに出す枠）の中では、窓の外へ戻さない
      const active0 = document.activeElement;
      if (
        active0 instanceof HTMLElement &&
        !sheet.current.contains(active0) &&
        active0.closest('[role="alertdialog"]') !== null
      )
        return;
      // フォーカスを窓の中で回す
      const items = [...sheet.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
        (el) => el.offsetParent !== null,
      );
      const first = items[0];
      const last = items[items.length - 1];
      if (first === undefined || last === undefined) return;
      const active = document.activeElement;
      const outside = !sheet.current.contains(active) || active === sheet.current;
      if (event.shiftKey && (outside || active === first)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (outside || active === last)) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [close, overlay]);

  if (!overlay) {
    return (
      <div className={styles.page} data-closing={closing ? '' : undefined}>
        <div
          className={styles.pageBackdrop}
          aria-hidden="true"
          style={backdrop === null ? undefined : { backgroundImage: `url("${backdrop}")` }}
        />
        <button type="button" className={styles.back} onClick={close}>
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path
              d="M15 6l-6 6 6 6"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          {BACK_LABEL}
        </button>
        <section ref={sheet} className={styles.window} aria-label="番組の詳細">
          {children}
        </section>
      </div>
    );
  }

  return (
    <div className={styles.overlay} data-closing={closing ? '' : undefined}>
      <button
        type="button"
        className={styles.backdrop}
        onClick={close}
        aria-label={CLOSE_LABEL}
        tabIndex={-1}
      />
      <div ref={scroller} className={styles.scroller}>
        <section
          ref={sheet}
          className={`${styles.window} ${styles.sheet}`}
          role="dialog"
          aria-modal="true"
          aria-label="番組の詳細"
          tabIndex={-1}
        >
          <span className={styles.handle} aria-hidden="true" />
          <button type="button" className={styles.close} onClick={close} aria-label={CLOSE_LABEL}>
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
              <path
                d="M6 6l12 12M18 6L6 18"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
              />
            </svg>
          </button>
          {children}
        </section>
      </div>
    </div>
  );
}
