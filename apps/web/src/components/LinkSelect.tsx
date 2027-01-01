/**
 * 選ぶと行き先へ移るセレクト。
 *
 * @module
 */

'use client';

import { useRouter } from 'next/navigation';
import styles from './LinkSelect.module.css';

/**
 * 選ぶと、その選択肢の行き先へ移るセレクト。並び順と分類の方法の切り替えに使う。
 * 行き先（URL）はサーバーが条件を引き継いで作る。
 */
export function LinkSelect({
  label,
  options,
  value,
  className,
}: {
  /** セレクトの名前 */
  label: string;
  /** 選択肢。`href`は選んだときの行き先 */
  options: readonly { value: string; label: string; href: string }[];
  /** いま選んでいる`value` */
  value: string;
  /** 置く場所に合わせた配置の調整 */
  className?: string | undefined;
}) {
  const router = useRouter();
  return (
    <label className={`${styles.field} ${className ?? ''}`}>
      <span className={styles.label}>{label}</span>
      <select
        className={styles.select}
        value={value}
        onChange={(event) => {
          const next = options.find((option) => option.value === event.target.value);
          if (next !== undefined) router.push(next.href);
        }}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}
