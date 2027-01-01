/**
 * 設定の項目のアイコン。
 *
 * @module
 */

import styles from './Settings.module.css';

/** 設定の項目の線画を表示する（24×24、線のみ、太さ1.8）。飾りなので読み上げない。大きさと色は置く場所のCSSで決める */
export function SettingsIcon({
  path,
  className,
}: {
  /** SVGの`path`の`d`属性 */
  path: string;
  /** 追加のCSSクラス */
  className?: string | undefined;
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={className === undefined ? styles.icon : `${styles.icon} ${className}`}
      aria-hidden="true"
      focusable="false"
    >
      <path d={path} />
    </svg>
  );
}
