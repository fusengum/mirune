/**
 * 見出しやバーの横に単独で置くリンク・ボタンのclassとアイコン。
 *
 * @module
 */

import styles from './AsideLink.module.css';

/** 見出しやバーの横に単独で置くリンク・ボタンのclass（アイコン付き・下線なし）。文の中のリンクには使わない */
export const asideLinkClass = styles.asideLink ?? '';

/** 単独のリンクのアイコン（24×24の線）のパス */
export const asideIcons = {
  /** 説明を開く */
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v5M12 7.5v.5',
  /** 別の画面へ移る */
  next: 'm9 6 6 6-6 6',
  /** 残した番組の一覧 */
  keep: 'M7 4h10v16l-5-3.5L7 20z',
  /** 登録の面を開く */
  edit: 'M4 20h4L19 9l-4-4L4 16zM14 6l4 4',
} as const;

/** 単独のリンクのアイコン。 */
export function AsideIcon({
  icon,
}: {
  /** 表示するアイコンの種類（`asideIcons`のキー） */
  icon: keyof typeof asideIcons;
}) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={asideIcons[icon]} />
    </svg>
  );
}
