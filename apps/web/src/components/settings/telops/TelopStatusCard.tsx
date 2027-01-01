/**
 * テロップの読み取りの状態のカード（設定「テロップの読み取り」）。
 *
 * @see docs/design/transcript-search.md §8.6
 * @module
 */
'use client';

import Link from 'next/link';
import { useState } from 'react';
import { SAVE_FAILED_TEXT } from '../../../lib/settings-messages';
import { type TelopCard, deriveTelopCard } from '../../../lib/telop-card';
import {
  OPEN_TRANSCRIPT_PAGE_LABEL,
  TELOP_ABSENT_HOWTO,
  TELOP_ABSENT_TEXT,
  TELOP_DOWNLOADING_TEXT,
  TELOP_FACT_DONE_TOTAL,
  TELOP_FALLING_BEHIND_TEXT,
  TELOP_FETCH_RETRY_NOTE,
  TELOP_IDLE_TEXT,
  TELOP_OFF_TEXT,
  TELOP_ORDER_NOTE,
  TELOP_PREPARING_TEXT,
  TELOP_STATUS_TITLE,
  TELOP_TILE_WAITING,
  TRANSCRIPT_PAGE_HREF,
  TRANSCRIPT_PAGE_LINK_LABEL,
  telopFailedNoticeText,
} from '../../../lib/telop-messages';
import type { TelopStatus, TelopWorker } from '../../../lib/telop-status-wire';
import {
  FACT_METHOD,
  FACT_METHOD_CPU,
  FACT_METHOD_GPU,
  FETCH_RETRY_BUSY_LABEL,
  FETCH_RETRY_DONE_TEXT,
  FETCH_RETRY_LABEL,
  TILE_DONE_TODAY,
  TILE_HOURS_TODAY,
  countText,
  hoursText,
} from '../../../lib/transcript-messages';
import local from '../ProcessingStatus.module.css';
import styles from '../Settings.module.css';
import mine from '../transcripts/Transcripts.module.css';
import { TelopFailures } from './TelopFailures';

/** 状態のカードを表示する（文字起こしと別のカード。形は同じ）。マシンが複数あるときは、マシンの呼び方を添えて1台ぶんずつ並べる */
export function TelopStatusCard({
  worker,
  status,
  showMachine,
  showFailures,
  onChanged,
}: {
  /** このカードのマシンの状況 */
  worker: TelopWorker;
  /** テロップの読み取り全体の状況 */
  status: TelopStatus;
  /** `true`のとき、マシンの呼び方を添える */
  showMachine: boolean;
  /** 失敗した番組の行を、このカードに出す（複数のカードのうち1枚のみ） */
  showFailures: boolean;
  /** やり直しなどで状況が変わったときに呼ばれる。親が取り直す */
  onChanged: () => void;
}) {
  const card = deriveTelopCard(worker, status);
  const headingId = `telop-status-${worker.label}`;
  return (
    <section className={styles.card} aria-labelledby={headingId}>
      <div className={mine.head}>
        <h2 id={headingId} className={styles.cardTitle}>
          {TELOP_STATUS_TITLE}
        </h2>
        <span className={mine.badge} data-tone={card.tone}>
          {card.badge}
        </span>
        {showMachine ? <span className={mine.machine}>{worker.label}</span> : null}
      </div>
      <CardBody
        card={card}
        worker={worker}
        status={status}
        failedNotice={showFailures && status.failedCount > 0}
        onChanged={onChanged}
      />
      {showFailures && card.kind !== 'absent' && status.failedCount > 0 ? (
        <TelopFailures
          items={status.failures}
          totalCount={status.failedCount}
          onChanged={onChanged}
        />
      ) : null}
    </section>
  );
}

/** 読み取れないとき（状態のキーがない、Redisを読めない）の状態のカードを表示する */
export function TelopUnreadableCard({
  badge,
  text,
}: {
  /** カードの状態のバッジの文字 */
  badge: string;
  /** 読み取れない理由の文 */
  text: string;
}) {
  return (
    <section className={styles.card} aria-labelledby="telop-status-unreadable">
      <div className={mine.head}>
        <h2 id="telop-status-unreadable" className={styles.cardTitle}>
          {TELOP_STATUS_TITLE}
        </h2>
        <span className={mine.badge} data-tone="warn">
          {badge}
        </span>
      </div>
      <p className={styles.notice} data-tone="warn" role="status">
        {text}
      </p>
    </section>
  );
}

function CardBody({
  card,
  worker,
  status,
  failedNotice,
  onChanged,
}: {
  /** カードの表示の決め方 */
  card: TelopCard;
  /** 読み取りを行うワーカーの状態 */
  worker: TelopWorker;
  /** テロップの読み取りの状態 */
  status: TelopStatus;
  /** 失敗した番組があるという注意を、数の下に出す */
  failedNotice: boolean;
  /** 操作の結果で状態が変わったときに呼ぶ */
  onChanged: () => void;
}) {
  const failed = failedNotice ? (
    <p className={styles.notice} data-tone="warn" role="status">
      {telopFailedNoticeText(status.failedCount)}
    </p>
  ) : null;
  switch (card.kind) {
    case 'absent':
      return (
        <>
          <p className={mine.text}>{TELOP_ABSENT_TEXT}</p>
          <p className={mine.text}>{TELOP_ABSENT_HOWTO}</p>
          <div className={styles.actions}>
            <Link href={TRANSCRIPT_PAGE_HREF} className={styles.button}>
              {OPEN_TRANSCRIPT_PAGE_LABEL}
            </Link>
          </div>
        </>
      );
    case 'preparing':
      return <p className={mine.text}>{TELOP_PREPARING_TEXT}</p>;
    case 'downloading':
      return <p className={mine.text}>{TELOP_DOWNLOADING_TEXT}</p>;
    case 'fetch-failed':
      return (
        <>
          <p className={styles.notice} data-tone="danger" role="status">
            {card.fetchFailure}
          </p>
          <p className={mine.text}>{TELOP_FETCH_RETRY_NOTE}</p>
          <FetchRetry onChanged={onChanged} />
        </>
      );
    case 'off':
      return (
        <>
          <p className={mine.text}>{TELOP_OFF_TEXT}</p>
          <Facts card={card} worker={worker} status={status} />
        </>
      );
    case 'idle':
      return (
        <>
          <Tiles status={status} />
          {failed}
          <p className={mine.text}>{TELOP_IDLE_TEXT}</p>
          <Facts card={card} worker={worker} status={status} />
        </>
      );
    case 'waiting':
    case 'running':
      return (
        <>
          <Tiles status={status} />
          {failed}
          {card.blockedText === null ? null : (
            <>
              <p className={styles.notice}>{card.blockedText}</p>
              {card.transcriptLink ? (
                <Link href={TRANSCRIPT_PAGE_HREF} className={mine.link}>
                  {TRANSCRIPT_PAGE_LINK_LABEL}
                </Link>
              ) : null}
            </>
          )}
          {card.fallingBehind ? (
            <p className={styles.notice} data-tone="warn">
              {TELOP_FALLING_BEHIND_TEXT}
            </p>
          ) : null}
          <Facts card={card} worker={worker} status={status} />
          {card.kind === 'running' ? <p className={styles.cardNote}>{TELOP_ORDER_NOTE}</p> : null}
        </>
      );
  }
}

function Tiles({
  status,
}: {
  /** 件数を出す、テロップの読み取りの状態 */
  status: TelopStatus;
}) {
  const tile = (label: string, value: string, unit: string) => (
    <div className={local.summaryItem} role="listitem">
      <span className={local.summaryLabel}>{label}</span>
      <span className={local.summaryValue}>
        {value}
        <span className={mine.unit}>{unit}</span>
      </span>
    </div>
  );
  return (
    <div className={local.summary} role="list" aria-label="テロップの読み取りの件数">
      {tile(TELOP_TILE_WAITING, status.backlog === null ? '—' : String(status.backlog), '件')}
      {tile(TILE_DONE_TODAY, String(status.today.count), '件')}
      {tile(TILE_HOURS_TODAY, hoursText(status.today.durationMs), '時間')}
    </div>
  );
}

function Facts({
  card,
  worker,
  status,
}: {
  /** カードの表示の決め方 */
  card: TelopCard;
  /** 読み取りを行うワーカーの状態 */
  worker: TelopWorker;
  /** テロップの読み取りの状態 */
  status: TelopStatus;
}) {
  if (!card.facts) return null;
  return (
    <dl className={styles.facts}>
      <div className={styles.fact}>
        <dt>{FACT_METHOD}</dt>
        <dd>{worker.provider === null ? '—' : card.gpu ? FACT_METHOD_GPU : FACT_METHOD_CPU}</dd>
      </div>
      <div className={styles.fact}>
        <dt>{TELOP_FACT_DONE_TOTAL}</dt>
        <dd>{countText(status.doneTotal)}</dd>
      </div>
    </dl>
  );
}

/** 「もう一度取得する」。取得の道は文字起こしと同じ（asrは両方のファイルのやり直しを受ける） */
function FetchRetry({
  onChanged,
}: {
  /** 取得をやり直したあとに呼ぶ */
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tone: 'ok' | 'danger'; text: string } | null>(null);
  const request = async () => {
    setBusy(true);
    setResult(null);
    try {
      const response = await fetch('/api/settings/transcripts/fetch-retry', { method: 'POST' });
      setResult(
        response.ok
          ? { tone: 'ok', text: FETCH_RETRY_DONE_TEXT }
          : { tone: 'danger', text: SAVE_FAILED_TEXT },
      );
      onChanged();
    } catch {
      setResult({ tone: 'danger', text: SAVE_FAILED_TEXT });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className={styles.actions}>
        <button
          type="button"
          className={`${styles.button} ${styles.primary}`}
          disabled={busy}
          aria-busy={busy}
          onClick={() => {
            void request();
          }}
        >
          {busy ? FETCH_RETRY_BUSY_LABEL : FETCH_RETRY_LABEL}
        </button>
      </div>
      {result === null ? null : (
        <p className={styles.notice} data-tone={result.tone} data-toast="" role="status">
          {result.text}
        </p>
      )}
    </>
  );
}
