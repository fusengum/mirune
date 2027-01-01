/**
 * 上のメニューの右にある、今のユーザーの丸と、ユーザーのメニュー。
 *
 * @see docs/design/users.md §13
 * @module
 */
'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import {
  ROLE_ADMIN_BADGE,
  ROLE_STANDARD_BADGE,
  USER_MENU_TITLE,
  VIEWER_ADD_LABEL,
  VIEWER_SWITCH_IMMERSIVE_LABEL,
  VIEWER_CHOOSE_LABEL,
  VIEWER_SETTINGS_LINK,
  VIEWER_SWITCH_LABEL,
  viewerButtonLabel,
} from '../../lib/viewer-messages';
import { viewerMorphName } from '../../lib/morph-names';
import type { ViewerInfo } from '../../lib/viewers';
import { Morph } from '../Glide';
import {
  IMMERSIVE_ENTER_HREF,
  IMMERSIVE_ENTER_LABEL,
  IMMERSIVE_EXIT_HREF,
  IMMERSIVE_EXIT_LABEL,
  immersiveMenuItems,
} from '../nav';
import { ViewerAvatar } from './ViewerAvatar';
import styles from './Viewers.module.css';
import { chooseViewer, switchViewer } from './switch-viewer';

const CHEVRON = 'M6 9l6 6 6-6';
const CHECK = 'M5 12l5 5 9-10';

/**
 * 上のメニューの右の、今のユーザーの丸と人のメニュー（PC。docs/design/users.md §13）。
 * 人を選んでいないとき（選ぶ画面を通らずに設定を開いたとき）は「ユーザーを選択する」のリンク。
 * メニューは「個人設定」（そのユーザーだけの設定）。ユーザーの管理は設定の画面にだけ置き、ここには出さない（個人設定と紛れるため）。
 * スマホは上のメニューがないので、下のタブの右端（MoreTab）が同じメニューを受け持つ
 */
export function ViewerMenu({
  current,
  viewers,
  immersive = false,
}: {
  /** 今のユーザー（選んでいなければnull） */
  current: ViewerInfo | null;
  /** 選べるユーザーの一覧 */
  viewers: readonly ViewerInfo[];
  /** イマーシブ：名前と矢印を出さず丸だけにし、選ぶ画面の丸とつなぐ（docs/design/immersive-mode.md §3.3） */
  immersive?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (current === null) {
    return (
      <div className={styles.who}>
        <Link href="/viewers" className={styles.whoButton}>
          <span className={styles.whoName}>{VIEWER_CHOOSE_LABEL}</span>
        </Link>
      </div>
    );
  }
  const single = viewers.length === 1;
  const roleLabel = current.isAdmin ? ROLE_ADMIN_BADGE : ROLE_STANDARD_BADGE;
  const close = () => {
    setOpen(false);
  };
  /** 個人設定の行（イマーシブも通常も同じ） */
  const userLinks = (
    <Link href="/user" role="menuitem" className={styles.menuItem} onClick={close}>
      {VIEWER_SETTINGS_LINK}
    </Link>
  );
  return (
    <div className={styles.who} ref={root}>
      <button
        type="button"
        className={immersive ? `${styles.whoButton} ${styles.whoCircle}` : styles.whoButton}
        aria-label={viewerButtonLabel(current.name)}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
        }}
      >
        <Morph name={viewerMorphName(current.id)}>
          <ViewerAvatar name={current.name} color={current.color} size={immersive ? 38 : 30} />
        </Morph>
        {immersive ? null : (
          <>
            <span className={styles.whoName}>{current.name}</span>
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              aria-hidden="true"
            >
              <path d={CHEVRON} />
            </svg>
          </>
        )}
      </button>
      {open && immersive ? (
        // イマーシブ：ユーザーの丸のメニュー。上のメニューにない行き先と、ユーザーの変更、通常の表示への切り替え
        // （docs/design/immersive-mode.md §13.2）
        <div className={styles.menu} role="menu">
          <div className={styles.menuHead}>
            {current.name}さん（{roleLabel}）
          </div>
          {userLinks}
          {single ? (
            current.isAdmin ? (
              <Link
                href="/settings/users?add=1"
                role="menuitem"
                className={styles.menuItem}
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
              role="menuitem"
              className={styles.menuItem}
              onClick={() => {
                void switchViewer();
              }}
            >
              {VIEWER_SWITCH_IMMERSIVE_LABEL}
            </button>
          )}
          {immersiveMenuItems
            .filter((item) => item.id !== 'settings' || current.isAdmin)
            .map((item) => (
              <Link
                key={item.id}
                href={item.href}
                role="menuitem"
                className={styles.menuItem}
                onClick={() => {
                  setOpen(false);
                }}
              >
                {item.label}
              </Link>
            ))}
          <hr className={styles.menuLine} />
          <a href={IMMERSIVE_EXIT_HREF} role="menuitem" className={styles.menuItem}>
            {IMMERSIVE_EXIT_LABEL}
          </a>
        </div>
      ) : open ? (
        <div className={styles.menu} role="menu">
          <div className={styles.menuHead}>
            {USER_MENU_TITLE}
            <small>
              {current.name}さん（{roleLabel}）
            </small>
          </div>
          {viewers.map((viewer) => (
            <button
              key={viewer.id}
              type="button"
              role="menuitem"
              className={styles.menuItem}
              onClick={() => {
                setOpen(false);
                if (viewer.id !== current.id) void chooseViewer(viewer);
              }}
            >
              <ViewerAvatar
                name={viewer.name}
                color={viewer.color}
                size={24}
                locked={viewer.hasPin}
              />
              {viewer.name}
              {viewer.id === current.id ? (
                <svg
                  className={styles.check}
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d={CHECK} />
                </svg>
              ) : null}
            </button>
          ))}
          <hr className={styles.menuLine} />
          {userLinks}
          {single ? (
            current.isAdmin ? (
              <Link
                href="/settings/users?add=1"
                role="menuitem"
                className={styles.menuItem}
                onClick={close}
              >
                {VIEWER_ADD_LABEL}
              </Link>
            ) : null
          ) : (
            <>
              <button
                type="button"
                role="menuitem"
                className={styles.menuItem}
                onClick={() => {
                  void switchViewer();
                }}
              >
                {VIEWER_SWITCH_LABEL}
              </button>
            </>
          )}
          <hr className={styles.menuLine} />
          <a href={IMMERSIVE_ENTER_HREF} role="menuitem" className={styles.menuItem}>
            {IMMERSIVE_ENTER_LABEL}
          </a>
        </div>
      ) : null}
    </div>
  );
}
