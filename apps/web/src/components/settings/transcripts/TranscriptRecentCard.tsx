/**
 * 最近の文字起こしのカード（設定「音声の文字起こし」）。
 *
 * @see docs/design/transcript-search.md §7.12
 * @module
 */
'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { programMeta } from '../../../lib/format';
import { deriveCard, recentCardSections } from '../../../lib/transcript-card';
import {
  CURRENT_PAUSED_LABEL,
  CURRENT_RUNNING_LABEL,
  RECENT_CURRENT_EMPTY,
  RECENT_CURRENT_TITLE,
  RECENT_DONE_EMPTY,
  RECENT_DONE_TITLE,
  RECENT_MORE_BUSY_LABEL,
  RECENT_MORE_LABEL,
  RECENT_NOTE,
  RECENT_TITLE,
  RECENT_UNPLAYABLE_TEXT,
  RECENT_WAITING_BADGE,
  RECENT_WAITING_TITLE,
  progressMinutesText,
  recentLineCountText,
  recentWaitingMoreText,
} from '../../../lib/transcript-messages';
import type {
  TranscriptCurrent,
  TranscriptRow,
  TranscriptStatus,
} from '../../../lib/transcript-status-wire';
import local from '../ProcessingStatus.module.css';
import styles from '../Settings.module.css';
import mine from './Transcripts.module.css';

/**
 * 最近の文字起こしのカードを表示する。文字起こし中、待ち（次の順に3件と残りの数）、
 * 最近完了した番組を並べる。どの行も押すと再生の画面を開く。再生できない番組は押せない行にして、理由を添える。
 * 出すかどうかと区画は`recentCardSections`で決める。「もっと見る」は、親が件数を増やして取り直す。
 */
export function TranscriptRecentCard({
  status,
  loadingMore,
  onMore,
}: {
  /** 文字起こしの状況 */
  status: TranscriptStatus;
  /** `true`のあいだは「もっと見る」を押せない（件数を増やして取り直している） */
  loadingMore: boolean;
  /** 「もっと見る」を押したときに呼ばれる */
  onMore: () => void;
}) {
  const { show, live } = recentCardSections(status.workers, status);
  if (!show) return null;
  const currents = status.workers.flatMap((worker) =>
    worker.current === null
      ? []
      : [{ current: worker.current, paused: deriveCard(worker, status).current === 'paused' }],
  );
  return (
    <section className={styles.card} aria-labelledby="transcript-recent-heading">
      <h2 id="transcript-recent-heading" className={styles.cardTitle}>
        {RECENT_TITLE}
      </h2>
      <p className={styles.cardNote}>{RECENT_NOTE}</p>
      {live ? (
        <div className={mine.sub}>
          <h3 className={mine.subTitle}>{RECENT_CURRENT_TITLE}</h3>
          {currents.length === 0 ? (
            <p className={mine.text}>{RECENT_CURRENT_EMPTY}</p>
          ) : (
            currents.map(({ current, paused }) => (
              <Current key={current.recordingId} current={current} paused={paused} />
            ))
          )}
        </div>
      ) : null}
      {status.waiting.length > 0 ? (
        <div className={mine.sub}>
          <h3 className={mine.subTitle}>{RECENT_WAITING_TITLE}</h3>
          <div>
            {status.waiting.map((row) => (
              <Row key={row.recordingId} row={row} right={<WaitingBadge />} />
            ))}
          </div>
          {status.waitingMore > 0 ? (
            <p className={styles.cardNote}>{recentWaitingMoreText(status.waitingMore)}</p>
          ) : null}
        </div>
      ) : null}
      <div className={mine.sub}>
        <h3 className={mine.subTitle}>{RECENT_DONE_TITLE}</h3>
        {status.recent.length === 0 ? (
          <p className={mine.text}>{RECENT_DONE_EMPTY}</p>
        ) : (
          <div>
            {status.recent.map((row) => (
              <Row
                key={row.recordingId}
                row={row}
                right={<span className={mine.count}>{recentLineCountText(row.lineCount)}</span>}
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
function Row({ row, right }: { row: TranscriptRow; right: ReactNode }) {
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

/** 文字起こし中の1件。進みの棒と、済んだ分／全体。止まっているあいだは灰色にして「一時停止中」 */
function Current({ current, paused }: { current: TranscriptCurrent; paused: boolean }) {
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
          aria-label={`${current.programName}の文字起こしの進み具合`}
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
        <span>{paused ? CURRENT_PAUSED_LABEL : CURRENT_RUNNING_LABEL}</span>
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
