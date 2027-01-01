/**
 * 予約する前の、チューナー不足の注意の表示。番組の詳細と検索・おすすめの詳細で使用する。
 *
 * @see docs/design/guide.md §10.2
 * @module
 */
import Link from 'next/link';
import { type GuideDay } from '../lib/guide-time';
import { OVERLAP_LINK, conflictWarningText } from '../lib/reservation-messages';
import { reservationsHref } from '../lib/reservation-tuners';
import type { ConflictingReservation } from '../lib/reservations';
import styles from './KeepButton.module.css';

/**
 * 予約する前の、チューナー不足の注意（docs/design/guide.md §10.2）。番組を選んだ時点の見込みで、
 * 「予約する」の上に出す。足りる見込みなら何も出さない
 */
export function ReserveWarning({
  conflicts,
  day,
  className,
}: {
  /** 重なる予約。足りる見込み（または判定しない）ならnull */
  conflicts: readonly ConflictingReservation[] | null;
  /** 番組の日（「重なっている予約を見る」で、予約の画面のチューナーごとのその日を開く） */
  day: GuideDay;
  /** 外側の要素に足すclass */
  className?: string | undefined;
}) {
  if (conflicts === null) return null;
  return (
    <p
      role="note"
      className={className === undefined ? styles.warn : `${styles.warn} ${className}`}
    >
      <span>
        {conflictWarningText(conflicts)}
        <Link href={reservationsHref('tuners', day)} className={styles.warnLink}>
          {OVERLAP_LINK}
        </Link>
      </span>
    </p>
  );
}
