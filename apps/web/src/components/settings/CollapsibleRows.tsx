/**
 * 表の中で、主チャンネルの行の下に畳んで置くサブチャンネルの行。設定の局の表で使用する。
 *
 * @module
 */
'use client';

import { type ReactNode, useState } from 'react';
import styles from './Settings.module.css';

/**
 * 表の中で、主チャンネルの行の下にサブチャンネルの行を畳んで置く。押すと開く（既定は畳む。番組表と同じ）。
 * 行はサーバーで描画したものをそのまま受け取れる。
 */
export function CollapsibleRows({
  label,
  openLabel,
  colSpan,
  children,
}: {
  /** 畳んでいるときのボタン（「サブチャンネルを表示（2）」） */
  label: string;
  /** 開いているときのボタン */
  openLabel: string;
  /** 表の列の数（開閉の行の幅） */
  colSpan: number;
  /** 開いたときに出すサブチャンネルの行 */
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <tr className={styles.subToggleRow}>
        <td colSpan={colSpan}>
          <button
            type="button"
            className={styles.subToggle}
            aria-expanded={open}
            onClick={() => {
              setOpen((prev) => !prev);
            }}
          >
            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" data-open={open}>
              <path
                d="M9 6l6 6-6 6"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                fill="none"
              />
            </svg>
            {open ? openLabel : label}
          </button>
        </td>
      </tr>
      {open ? children : null}
    </>
  );
}
