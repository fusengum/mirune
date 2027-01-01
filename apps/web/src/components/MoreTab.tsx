/**
 * スマホの下のタブの右端「今のユーザー」と、押すと出るユーザーのメニュー。
 *
 * @see docs/design/users.md §21
 * @module
 */

'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { GlideBackground } from './Glide';
import styles from './MoreTab.module.css';
import {
  IMMERSIVE_ENTER_HREF,
  IMMERSIVE_ENTER_LABEL,
  IMMERSIVE_EXIT_HREF,
  IMMERSIVE_EXIT_LABEL,
  USER_TAB_ICON_PATH,
  immersiveMenuItems,
  isMoreItemCurrent,
  moreItems,
} from './nav';
import {
  ROLE_ADMIN_BADGE,
  ROLE_STANDARD_BADGE,
  USER_MENU_TITLE,
  USER_TAB_LABEL,
  VIEWER_ADD_LABEL,
  VIEWER_SETTINGS_LINK,
  userTabAriaLabel,
  VIEWER_SWITCH_IMMERSIVE_LABEL,
  VIEWER_CHOOSE_LABEL,
  VIEWER_SWITCH_LABEL,
} from '../lib/viewer-messages';
import type { ViewerInfo } from '../lib/viewers';
import { ViewerAvatar } from './viewers/ViewerAvatar';
import { switchViewer } from './viewers/switch-viewer';

/**
 * スマホの下のタブの5つめ「今のユーザー」と、押すと下から出るユーザーのメニュー（上のメニューの右の丸はスマホでは出さない）。
 * シートの先頭にユーザーの行（「個人設定」「ユーザーを切り替える」。ユーザーの管理は設定の画面にだけ置く）、続けて、タブに出さない行き先
 * （予約、キャプチャ、設定、全録の状態）を1行ずつ並べる。行を押すとその画面へ移り、シートは閉じる。後ろの暗い背景・「閉じる」・Escでも閉じる。
 * 形は再生画面の「その他」（PlayerSheet）と同じ：ハンドル、上の角丸、下は端末の安全な余白まで。
 * 描く場所はbody（下のタブより手前に出すため）。
 */
export function MoreTab({
  className,
  active,
  immersive = false,
  viewer = null,
}: {
  /** タブの見た目（AppShellの.tab。ほかのタブと同じ大きさと色） */
  className: string | undefined;
  /** ユーザーのメニューの中の画面を開いている（タブを選んでいる状態にする） */
  active: boolean;
  /** イマーシブ：選んでいるとき、淡い青の背景が滑る（AppShellの他のタブと同じ名前） */
  immersive?: boolean;
  /** タブに出す今のユーザー。`single`はユーザーが1人だけ（「ユーザーを切り替える」の代わりに、管理者には「ユーザーを追加」を出す） */
  viewer?: { current: ViewerInfo | null; single: boolean } | null;
}) {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const tabRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  const close = useCallback(() => {
    setOpen(false);
    // 開く前にいたタブへ戻す（キーボードと読み上げで、場所を見失わない）
    tabRef.current?.focus();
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
        ref={tabRef}
        type="button"
        className={[className, styles.tabButton].filter((name) => name !== undefined).join(' ')}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={userTabAriaLabel(viewer?.current?.name ?? USER_TAB_LABEL)}
        {...(active ? { 'aria-current': 'page' as const } : {})}
        onClick={() => {
          setOpen(true);
        }}
      >
        {immersive && active ? <GlideBackground name="immersive-tab-glide" /> : null}
        {viewer?.current === null || viewer === null ? (
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d={USER_TAB_ICON_PATH} />
          </svg>
        ) : (
          <ViewerAvatar name={viewer.current.name} color={viewer.current.color} size={26} />
        )}
        <span className={styles.tabName}>{viewer?.current?.name ?? USER_TAB_LABEL}</span>
      </button>
      {open
        ? createPortal(
            <>
              <div className={styles.backdrop} onClick={close} aria-hidden="true" />
              <div
                className={styles.sheet}
                role="dialog"
                aria-modal="true"
                aria-label={USER_MENU_TITLE}
              >
                <div className={styles.handle} />
                <div className={styles.head}>
                  <h2 className={styles.title}>{USER_MENU_TITLE}</h2>
                  <button ref={closeRef} type="button" className={styles.close} onClick={close}>
                    閉じる
                  </button>
                </div>
                <nav className={styles.list} aria-label={USER_MENU_TITLE}>
                  {viewer === null ? null : (
                    <>
                      <div className={`${styles.row} ${styles.viewerRow}`}>
                        {viewer.current === null ? null : (
                          <ViewerAvatar
                            name={viewer.current.name}
                            color={viewer.current.color}
                            size={36}
                          />
                        )}
                        {viewer.current?.name ?? VIEWER_CHOOSE_LABEL}
                        {viewer.current === null ? null : (
                          <span className={styles.viewerAction}>
                            {viewer.current.isAdmin ? ROLE_ADMIN_BADGE : ROLE_STANDARD_BADGE}
                          </span>
                        )}
                      </div>
                      {viewer.current === null ? null : (
                        <Link
                          href="/user"
                          className={styles.row}
                          {...(pathname === '/user' ? { 'aria-current': 'page' as const } : {})}
                          onClick={() => {
                            setOpen(false);
                          }}
                        >
                          {VIEWER_SETTINGS_LINK}
                        </Link>
                      )}
                      {viewer.single ? (
                        viewer.current?.isAdmin === true ? (
                          <Link
                            href="/settings/users?add=1"
                            className={styles.row}
                            onClick={() => {
                              setOpen(false);
                            }}
                          >
                            {VIEWER_ADD_LABEL}
                          </Link>
                        ) : null
                      ) : (
                        <button
                          type="button"
                          className={`${styles.row} ${styles.viewerRow}`}
                          onClick={() => {
                            void switchViewer();
                          }}
                        >
                          {immersive ? VIEWER_SWITCH_IMMERSIVE_LABEL : VIEWER_SWITCH_LABEL}
                        </button>
                      )}
                    </>
                  )}
                  {(immersive ? immersiveMenuItems : moreItems)
                    // 設定は管理者にだけ出す（標準ユーザーには見せない）
                    .filter((item) => item.id !== 'settings' || viewer?.current?.isAdmin !== false)
                    .map((item) => (
                      <Link
                        key={item.id}
                        href={item.href}
                        className={styles.row}
                        {...(isMoreItemCurrent(item, pathname)
                          ? { 'aria-current': 'page' as const }
                          : {})}
                        onClick={() => {
                          setOpen(false);
                        }}
                      >
                        <svg
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.8"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <path d={item.iconPath} />
                        </svg>
                        {item.label}
                      </Link>
                    ))}
                  {immersive ? (
                    // 通常の表示へ戻す（cookieを書いてホームへ移る。先読みで切り替わらないよう、ふつうの<a>）
                    <a href={IMMERSIVE_EXIT_HREF} className={styles.row}>
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <path d="M4 5h16v11H4zM8 20h8M12 16v4" />
                      </svg>
                      {IMMERSIVE_EXIT_LABEL}
                    </a>
                  ) : (
                    <a href={IMMERSIVE_ENTER_HREF} className={styles.row}>
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <path d="M4 5h16v11H4zM8 20h8M12 16v4" />
                      </svg>
                      {IMMERSIVE_ENTER_LABEL}
                    </a>
                  )}
                </nav>
              </div>
            </>,
            document.body,
          )
        : null}
    </>
  );
}
