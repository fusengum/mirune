/**
 * 音声の文字起こしの状態のカード（設定「音声の文字起こし」）。
 *
 * @see docs/design/transcript-search.md §7.12
 * @module
 */
'use client';

import { useState } from 'react';
import { SAVE_FAILED_TEXT } from '../../../lib/settings-messages';
import { type TranscriptCard, deriveCard } from '../../../lib/transcript-card';
import {
  ABSENT_HOWTO_LEAD,
  ABSENT_HOWTO_NOTE,
  ABSENT_HOWTO_STEPS,
  ABSENT_NO_GPU_WARNING,
  ABSENT_TEXT,
  DOWNLOADING_NOTE,
  DOWNLOADING_TEXT,
  FACT_DONE_TOTAL,
  FACT_METHOD,
  FACT_METHOD_CPU,
  FACT_METHOD_GPU,
  FALLING_BEHIND_TEXT,
  FETCH_INTERRUPTED_TEXT,
  FETCH_RETRY_BUSY_LABEL,
  FETCH_RETRY_DONE_TEXT,
  FETCH_RETRY_LABEL,
  FETCH_RETRY_NOTE,
  IDLE_TEXT,
  OFF_TEXT,
  PREPARING_NOTE,
  PREPARING_TEXT,
  RUNNING_ORDER_NOTE,
  TILE_DONE_TODAY,
  TILE_HOURS_TODAY,
  TILE_WAITING,
  TRANSCRIPT_STATUS_TITLE,
  countText,
  failedNoticeText,
  hoursText,
} from '../../../lib/transcript-messages';
import type { TranscriptStatus, TranscriptWorker } from '../../../lib/transcript-status-wire';
import local from '../ProcessingStatus.module.css';
import styles from '../Settings.module.css';
import mine from './Transcripts.module.css';
import { TranscriptFailures } from './TranscriptFailures';

/** 状態のカードを表示する。マシンが複数あるときは、マシンの呼び方を添えて1台ぶんずつ並べる */
export function TranscriptStatusCard({
  worker,
  status,
  showMachine,
  showFailures,
  onChanged,
}: {
  /** このカードのマシンの状況 */
  worker: TranscriptWorker;
  /** 文字起こし全体の状況 */
  status: TranscriptStatus;
  /** `true`のとき、マシンの呼び方を添える */
  showMachine: boolean;
  /** 失敗した番組の行を、このカードに出す（複数のカードのうち1枚のみ） */
  showFailures: boolean;
  /** やり直しなどで状況が変わったときに呼ばれる。親が取り直す */
  onChanged: () => void;
}) {
  const card = deriveCard(worker, status);
  const headingId = `transcript-status-${worker.label}`;
  return (
    <section className={styles.card} aria-labelledby={headingId}>
      <div className={mine.head}>
        <h2 id={headingId} className={styles.cardTitle}>
          {TRANSCRIPT_STATUS_TITLE}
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
        <TranscriptFailures
          items={status.failures}
          totalCount={status.failedCount}
          onChanged={onChanged}
        />
      ) : null}
    </section>
  );
}

/** 読み取れないとき（状態のキーがない、Redisを読めない）の状態のカードを表示する */
export function TranscriptUnreadableCard({
  badge,
  text,
}: {
  /** カードの状態のバッジの文字 */
  badge: string;
  /** 読み取れない理由の文 */
  text: string;
}) {
  return (
    <section className={styles.card} aria-labelledby="transcript-status-unreadable">
      <div className={mine.head}>
        <h2 id="transcript-status-unreadable" className={styles.cardTitle}>
          {TRANSCRIPT_STATUS_TITLE}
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
  card: TranscriptCard;
  /** 文字起こしを行うワーカーの状態 */
  worker: TranscriptWorker;
  /** 文字起こしの状態 */
  status: TranscriptStatus;
  /** 失敗した番組があるという注意を、数の下に出す */
  failedNotice: boolean;
  /** 操作の結果で状態が変わったときに呼ぶ */
  onChanged: () => void;
}) {
  const failed = failedNotice ? (
    <p className={styles.notice} data-tone="warn" role="status">
      {failedNoticeText(status.failedCount)}
    </p>
  ) : null;
  switch (card.kind) {
    case 'absent':
      return (
        <>
          <p className={mine.text}>{ABSENT_TEXT}</p>
          {card.noGpuWarning ? (
            <p className={styles.notice} data-tone="warn">
              {ABSENT_NO_GPU_WARNING}
            </p>
          ) : null}
          <p className={mine.text}>{ABSENT_HOWTO_LEAD}</p>
          <ol className={mine.steps}>
            {ABSENT_HOWTO_STEPS.map((step) => (
              <li key={step.before}>
                {step.before}
                {step.code === '' ? null : <code>{step.code}</code>}
                {step.after}
              </li>
            ))}
          </ol>
          <p className={styles.cardNote}>{ABSENT_HOWTO_NOTE}</p>
        </>
      );
    case 'preparing':
      return (
        <>
          <p className={mine.text}>{PREPARING_TEXT}</p>
          <p className={styles.cardNote}>{PREPARING_NOTE}</p>
        </>
      );
    case 'downloading':
      return (
        <>
          <p className={mine.text}>{DOWNLOADING_TEXT}</p>
          <Download card={card} />
          <p className={styles.cardNote}>{DOWNLOADING_NOTE}</p>
        </>
      );
    case 'fetch-failed':
      return (
        <>
          <p className={styles.notice} data-tone="danger" role="status">
            {card.fetchFailure}
          </p>
          <Download card={card} interrupted />
          <p className={mine.text}>{FETCH_RETRY_NOTE}</p>
          <FetchRetry onChanged={onChanged} />
        </>
      );
    case 'off':
      return (
        <>
          <p className={mine.text}>{OFF_TEXT}</p>
          <Facts card={card} worker={worker} status={status} />
        </>
      );
    case 'idle':
      return (
        <>
          <Tiles status={status} />
          {failed}
          <p className={mine.text}>{IDLE_TEXT}</p>
          <Facts card={card} worker={worker} status={status} />
        </>
      );
    case 'waiting':
    case 'running':
      return (
        <>
          <Tiles status={status} />
          {failed}
          {card.blockedText === null ? null : <p className={styles.notice}>{card.blockedText}</p>}
          {card.fallingBehind ? (
            <p className={styles.notice} data-tone="warn">
              {FALLING_BEHIND_TEXT}
            </p>
          ) : null}
          <Facts card={card} worker={worker} status={status} />
          {card.kind === 'running' ? <p className={styles.cardNote}>{RUNNING_ORDER_NOTE}</p> : null}
        </>
      );
  }
}

function Tiles({
  status,
}: {
  /** 件数を出す、文字起こしの状態 */
  status: TranscriptStatus;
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
    <div className={local.summary} role="list" aria-label="文字起こしの件数">
      {tile(TILE_WAITING, status.backlog === null ? '—' : String(status.backlog), '件')}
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
  card: TranscriptCard;
  /** 文字起こしを行うワーカーの状態 */
  worker: TranscriptWorker;
  /** 文字起こしの状態 */
  status: TranscriptStatus;
}) {
  if (!card.facts) return null;
  return (
    <dl className={styles.facts}>
      <div className={styles.fact}>
        <dt>{FACT_METHOD}</dt>
        <dd>{worker.device === null ? '—' : card.gpu ? FACT_METHOD_GPU : FACT_METHOD_CPU}</dd>
      </div>
      <div className={styles.fact}>
        <dt>{FACT_DONE_TOTAL}</dt>
        <dd>{countText(status.doneTotal)}</dd>
      </div>
    </dl>
  );
}

function Download({
  card,
  interrupted = false,
}: {
  /** 取得の進み具合を持つカード */
  card: TranscriptCard;
  /** 取得が中断されているか。中断中は進み具合を止めて表示する */
  interrupted?: boolean;
}) {
  const d = card.download;
  if (d === null) return null;
  return (
    <>
      <div className={local.progressRow}>
        <div
          className={local.track}
          role="progressbar"
          aria-label="取得の進み具合"
          aria-valuemin={0}
          aria-valuemax={100}
          {...(d.percent === null ? {} : { 'aria-valuenow': d.percent })}
        >
          <div
            className={
              interrupted
                ? `${local.fill} ${mine.paused}`
                : d.percent === null
                  ? `${local.fill} ${local.fillUnknown}`
                  : local.fill
            }
            style={{ width: `${d.percent ?? 0}%` }}
          />
        </div>
        <span className={mine.percent}>{d.percent === null ? '—' : `${d.percent} %`}</span>
      </div>
      <div className={local.detail}>
        {d.size === null ? null : <span>{d.size}</span>}
        {interrupted ? (
          <span>{FETCH_INTERRUPTED_TEXT}</span>
        ) : (
          <>
            {d.speed === null ? null : <span>{d.speed}</span>}
            {d.eta === null ? null : <span>{d.eta}</span>}
          </>
        )}
      </div>
    </>
  );
}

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
