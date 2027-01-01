/**
 * 最近のテロップの読み取りのカード（設定「テロップの読み取り」）。
 *
 * @see docs/design/transcript-search.md §8.6
 * @module
 */
'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { programMeta } from '../../../lib/format';
import { deriveTelopCard, telopRecentSections } from '../../../lib/telop-card';
import {
  TELOP_CURRENT_RUNNING_LABEL,
  TELOP_RECENT_CURRENT_EMPTY,
  TELOP_RECENT_CURRENT_TITLE,
  TELOP_RECENT_DONE_EMPTY,
  TELOP_RECENT_DONE_TITLE,
  TELOP_RECENT_TITLE,
  TELOP_RECENT_WAITING_TITLE,
  telopSceneCountText,
  telopWaitingMoreText,
} from '../../../lib/telop-messages';
import type { TelopCurrent, TelopRow, TelopStatus } from '../../../lib/telop-status-wire';
import {
  CURRENT_PAUSED_LABEL,
  RECENT_MORE_BUSY_LABEL,
  RECENT_MORE_LABEL,
  RECENT_NOTE,
  RECENT_UNPLAYABLE_TEXT,
  RECENT_WAITING_BADGE,
  progressMinutesText,
} from '../../../lib/transcript-messages';
import local from '../ProcessingStatus.module.css';
import styles from '../Settings.module.css';
import mine from '../transcripts/Transcripts.module.css';

/**
 * 最近の読み取りのカードを表示する（「最近の文字起こし」と同じ形）。読み取り中、待ち（次の順に3件と残りの数）、
 * 最近完了した番組を並べる。どの行も押すと再生の画面を開く。再生できない番組は押せない行にして、理由を添える。
 * 出すかどうかと区画は`telopRecentSections`で決める。「もっと見る」は、親が件数を増やして取り直す。
 */
export function TelopRecentCard({
  status,
  loadingMore,
  onMore,
}: {
  /** テロップの読み取りの状況 */
  status: TelopStatus;
  /** `true`のあいだは「もっと見る」を押せない（件数を増やして取り直している） */
  loadingMore: boolean;
  /** 「もっと見る」を押したときに呼ばれる */
  onMore: () => void;
}) {
  const { show, live } = telopRecentSections(status.workers, status);
  if (!show) return null;
  const currents = status.workers.flatMap((worker) =>
    worker.current === null
      ? []
      : [{ current: worker.current, paused: deriveTelopCard(worker, status).current === 'paused' }],
  );
  return (
    <section className={styles.card} aria-labelledby="telop-recent-heading">
      <h2 id="telop-recent-heading" className={styles.cardTitle}>
        {TELOP_RECENT_TITLE}
      </h2>
      <p className={styles.cardNote}>{RECENT_NOTE}</p>
      {live ? (
        <div className={mine.sub}>
          <h3 className={mine.subTitle}>{TELOP_RECENT_CURRENT_TITLE}</h3>
          {currents.length === 0 ? (
            <p className={mine.text}>{TELOP_RECENT_CURRENT_EMPTY}</p>
          ) : (
            currents.map(({ current, paused }) => (
              <Current key={current.recordingId} current={current} paused={paused} />
            ))
          )}
        </div>
      ) : null}
      {live && status.waiting.length > 0 ? (
        <div className={mine.sub}>
          <h3 className={mine.subTitle}>{TELOP_RECENT_WAITING_TITLE}</h3>
          <div>
            {status.waiting.map((row) => (
              <Row key={row.recordingId} row={row} right={<WaitingBadge />} />
            ))}
          </div>
          {status.waitingMore > 0 ? (
            <p className={styles.cardNote}>{telopWaitingMoreText(status.waitingMore)}</p>
          ) : null}
        </div>
      ) : null}
      <div className={mine.sub}>
        <h3 className={mine.subTitle}>{TELOP_RECENT_DONE_TITLE}</h3>
        {status.recent.length === 0 ? (
          <p className={mine.text}>{TELOP_RECENT_DONE_EMPTY}</p>
        ) : (
          <div>
            {status.recent.map((row) => (
              <Row
                key={row.recordingId}
                row={row}
                right={<span className={mine.count}>{telopSceneCountText(row.lineCount)}</span>}
              />
            ))}
          </div>
        )}
        {status.recentMore ? (
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.button}
              disabled={loadingMore}
              aria-busy={loadingMore}
              onClick={onMore}
            >
              {loadingMore ? RECENT_MORE_BUSY_LABEL : RECENT_MORE_LABEL}
            </button>
          </div>
        ) : null}
      </div>
    </section>
  );
}

function WaitingBadge() {
  return (
    <span className={mine.badge} data-tone="line">
      {RECENT_WAITING_BADGE}
    </span>
  );
}

/** 番組名、放送の日時と局、右にバッジか数を表示する。再生できるときは再生の画面へのリンク、できないときは理由を添えた押せない行 */
function Row({ row, right }: { row: TelopRow; right: ReactNode }) {
  const body = (
    <>
      <span className={mine.rowBody}>
        <b className={mine.rowName}>{row.programName}</b>
        <span className={mine.rowMeta}>
          {programMeta({
            startAt: new Date(row.startAt),
            durationMs: row.programDurationMs,
            channelName: row.channelName,
          })}
        </span>
        {row.playMediaId === null ? (
          <span className={mine.rowMeta}>{RECENT_UNPLAYABLE_TEXT}</span>
        ) : null}
      </span>
      {right}
    </>
  );
  return row.playMediaId === null ? (
    <div className={`${mine.row} ${mine.rowDead}`}>{body}</div>
  ) : (
    <Link href={`/watch/${row.playMediaId}`} className={`${mine.row} ${mine.rowGo}`}>
      {body}
    </Link>
  );
}

/** 読み取り中の1件。進みの棒と、済んだ分／全体。止まっているあいだは灰色にして「一時停止中」 */
function Current({ current, paused }: { current: TelopCurrent; paused: boolean }) {
  const percent =
    current.totalMs > 0 ? Math.min(100, Math.floor((current.doneMs / current.totalMs) * 100)) : 0;
  const body = (
    <>
      <div className={local.itemHead}>
        <span className={local.name}>{current.programName}</span>
        <span className={local.meta}>
          {programMeta({
            startAt: new Date(current.startAt),
            durationMs: current.programDurationMs,
            channelName: current.channelName,
          })}
        </span>
      </div>
      <div className={local.progressRow}>
        <div
          className={local.track}
          role="progressbar"
          aria-label={`${current.programName}の読み取りの進み具合`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <div
            className={paused ? `${local.fill} ${mine.paused}` : local.fill}
            style={{ width: `${percent}%` }}
          />
        </div>
        <span className={mine.percent}>{percent} %</span>
      </div>
      <div className={local.detail}>
        <span>{paused ? CURRENT_PAUSED_LABEL : TELOP_CURRENT_RUNNING_LABEL}</span>
        <span>{progressMinutesText(current.doneMs, current.totalMs)}</span>
        {current.playMediaId === null ? <span>{RECENT_UNPLAYABLE_TEXT}</span> : null}
      </div>
    </>
  );
  return current.playMediaId === null ? (
    <div className={local.item}>{body}</div>
  ) : (
    <Link href={`/watch/${current.playMediaId}`} className={`${local.item} ${mine.currentGo}`}>
      {body}
    </Link>
  );
}
