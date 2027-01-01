/**
 * 予約の画面の「チューナーごと」の表。予約の画面（`/reservations`）で使用する。
 *
 * @see docs/design/reservation.md §15.2
 * @module
 */
import { displayText } from '@mirune/shared/domain';
import Link from 'next/link';
import type { CSSProperties } from 'react';
import { formatClock } from '../lib/format';
import { type GuideDay, hourLabels } from '../lib/guide-time';
import { RECORDING_BADGE, TUNER_MISSED_HEADING } from '../lib/reservation-messages';
import {
  type TunerSchedule,
  type TunerScheduleItem,
  reservationsHref,
} from '../lib/reservation-tuners';
import { Badge } from './Badge';
import guide from './Guide.module.css';
import { NowLine } from './GuideScroller';
import styles from './ReservationTunerGrid.module.css';

/**
 * 分（日の頭から）を表の縦の長さにするCSSの式。
 *
 * @param minutes 分
 * @returns `calc(...)`の式
 */
const minutesCss = (minutes: number): string =>
  `calc(var(--guide-hour-px) / 60 * ${minutes.toFixed(3)})`;

/** 表の中の予約1件のブロック。押すと番組の詳細へ移る */
function Block({
  item,
  day,
  missed = false,
}: {
  /** 予約1件 */
  item: TunerScheduleItem;
  /** 表の日 */
  day: GuideDay;
  /** 録画できない見込みの列のブロックか */
  missed?: boolean;
}) {
  const style = {
    top: minutesCss(item.startMin),
    height: minutesCss(item.lengthMin),
    ...(missed ? { '--lane': item.missedLane ?? 0 } : {}),
  } as CSSProperties;
  return (
    <Link
      href={reservationsHref('tuners', day, item.programId)}
      scroll={false}
      prefetch={false}
      className={missed ? `${styles.block} ${styles.missed}` : styles.block}
      style={style}
    >
      <span className={styles.time}>
        {formatClock(item.startAt)}〜{formatClock(item.endAt)}
      </span>
      <span className={styles.name}>{displayText(item.programName)}</span>
      <span className={styles.channel}>{displayText(item.channelName)}</span>
      {item.status === 'recording' ? <Badge>{RECORDING_BADGE}</Badge> : null}
    </Link>
  );
}

/**
 * 予約の画面の「チューナーごと」の表（docs/design/reservation.md §15.2。EDCBのチューナー画面の形）。
 * 番組表と同じ向き・大きさ（`--guide-hour-px`）で、チューナーを列にして予約のブロックを置く。ブロックは番組の詳細へ
 * （「予約を取り消す」がある）。色は灰と、録画できない見込みの赤のみ
 */
export function ReservationTunerGrid({
  schedule,
  day,
}: {
  /** チューナーごとの予約の割り当て */
  schedule: TunerSchedule;
  /** 表の日 */
  day: GuideDay;
}) {
  const hasMissed = schedule.missed.length > 0;
  const cols = schedule.columns.length + (hasMissed ? 1 : 0);
  return (
    <div className={guide.inner} style={{ '--guide-cols': cols } as CSSProperties}>
      <div className={guide.headRow}>
        <div className={guide.corner} />
        {schedule.columns.map((column) => (
          <div key={column.label} className={styles.head}>
            {column.label}
            <small>{column.bands}</small>
          </div>
        ))}
        {hasMissed ? (
          <div className={`${styles.head} ${styles.headMissed}`}>{TUNER_MISSED_HEADING}</div>
        ) : null}
      </div>
      <div className={guide.body} data-guide-body>
        <div className={guide.times}>
          {hourLabels().map((hour, index) => (
            <div key={index} className={guide.hour}>
              {hour}
            </div>
          ))}
          {/* 予約がチューナーの台数を超える時間 */}
          {schedule.short.map((range) => (
            <span
              key={range.startMin}
              className={styles.short}
              style={{ top: minutesCss(range.startMin), height: minutesCss(range.lengthMin) }}
              aria-hidden="true"
            />
          ))}
        </div>
        {schedule.columns.map((column) => (
          <div key={column.label} className={styles.column} role="group" aria-label={column.label}>
            {column.items.map((item) => (
              <Block key={item.id} item={item} day={day} />
            ))}
          </div>
        ))}
        {hasMissed ? (
          <div
            className={`${styles.column} ${styles.columnMissed}`}
            role="group"
            aria-label={TUNER_MISSED_HEADING}
            style={{ '--lanes': schedule.missedLanes } as CSSProperties}
          >
            {schedule.missed.map((item) => (
              <Block key={item.id} item={item} day={day} missed />
            ))}
          </div>
        ) : null}
        <NowLine day={day} />
      </div>
    </div>
  );
}
