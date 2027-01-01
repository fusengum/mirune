/**
 * 「処理の状況」の「DR（放送画質）を残す処理」の区画（DR（放送画質）のまま残す間のみ）。
 *
 * 処理中・待っている・残せなかった番組の数と、処理中の番組の進み具合、残せなかった番組（やり直せるものは「やり直す」）を出す。
 *
 * @see docs/design/dr-store.md §16.2
 * @module
 */

'use client';

import { useState } from 'react';
import { percentText } from '../../lib/convert-status-messages';
import { programMeta } from '../../lib/format';
import {
  STORE_COPY_ACTIVE_EMPTY,
  STORE_COPY_ACTIVE_TITLE,
  STORE_COPY_FAILED_EMPTY,
  STORE_COPY_FAILED_GONE,
  STORE_COPY_FAILED_RETRYABLE,
  STORE_COPY_FAILED_TITLE,
  STORE_COPY_NOTE,
  STORE_COPY_RETRY_DONE,
  STORE_COPY_RETRY_ERROR_TEXT,
  STORE_COPY_RETRY_GONE_TEXT,
  STORE_COPY_RETRY_LABEL,
  STORE_COPY_RETRY_NOT_FAILED_TEXT,
  STORE_COPY_RETRYING_LABEL,
  storeCopyMoreFailedText,
} from '../../lib/processing-status-messages';
import type { StoreCopyStatus } from '../../lib/store-copy-status-wire';
import local from './ProcessingStatus.module.css';
import styles from './Settings.module.css';
import { ShowMoreList } from './ShowMoreList';

/**
 * 「DR（放送画質）を残す処理」の区画を表示する（{@link ProcessingStatusView}の中で使う）
 */
export function StoreCopySection({
  status,
  onChanged,
}: {
  /** 処理中・待ち・残せなかった番組 */
  status: StoreCopyStatus;
  /** やり直しのあと、画面の状況を取り直すのに呼ぶ */
  onChanged: () => void;
}) {
  const [busyId, setBusyId] = useState<number | null>(null);
  const [result, setResult] = useState<{ tone: 'ok' | 'danger'; text: string } | null>(null);

  const retry = async (mediaId: number) => {
    setBusyId(mediaId);
    setResult(null);
    try {
      const response = await fetch(`/api/status/store-copies/${mediaId}/retry`, {
        method: 'POST',
      });
      const body = (await response.json().catch(() => ({}))) as { error?: unknown };
      setResult(
        response.ok
          ? { tone: 'ok', text: STORE_COPY_RETRY_DONE }
          : {
              tone: 'danger',
              text:
                body.error === 'gone'
                  ? STORE_COPY_RETRY_GONE_TEXT
                  : body.error === 'not_failed'
                    ? STORE_COPY_RETRY_NOT_FAILED_TEXT
                    : STORE_COPY_RETRY_ERROR_TEXT,
            },
      );
      onChanged();
    } catch {
      setResult({ tone: 'danger', text: STORE_COPY_RETRY_ERROR_TEXT });
    } finally {
      setBusyId(null);
    }
  };

  const more = storeCopyMoreFailedText(status.failedCount - status.failures.length);
  return (
    <>
      <p className={styles.cardNote}>{STORE_COPY_NOTE}</p>
      <section className={local.block} aria-labelledby="store-copy-active-heading">
        <h3 id="store-copy-active-heading" className={local.blockTitle}>
          {STORE_COPY_ACTIVE_TITLE}
        </h3>
        {status.active.length === 0 ? (
          <p className={styles.muted}>{STORE_COPY_ACTIVE_EMPTY}</p>
        ) : (
          <ul className={styles.list}>
            {status.active.map((item) => (
              <li key={`m${item.mediaId}`} className={local.item}>
                <div className={local.itemHead}>
                  <span className={local.name}>{item.programName}</span>
                  <span className={local.meta}>
                    {programMeta({
                      startAt: item.startAt,
                      durationMs: item.durationMs,
                      channelName: item.channelName,
                    })}
                  </span>
                </div>
                <div className={local.progressRow}>
                  <div
                    className={local.track}
                    role="progressbar"
                    aria-label={`${item.programName}のDR（放送画質）を残す進み具合`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    {...(item.percent === null ? {} : { 'aria-valuenow': item.percent })}
                  >
                    <div
                      className={
                        item.percent === null ? `${local.fill} ${local.fillUnknown}` : local.fill
                      }
                      style={{ width: `${item.percent ?? 100}%` }}
                    />
                  </div>
                  <span className={local.percent}>
                    {item.percent === null ? '—' : percentText(item.percent)}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className={local.block} aria-labelledby="store-copy-failed-heading">
        <h3 id="store-copy-failed-heading" className={local.blockTitle}>
          {STORE_COPY_FAILED_TITLE}
        </h3>
        {status.failures.length === 0 ? (
          <p className={styles.muted}>{STORE_COPY_FAILED_EMPTY}</p>
        ) : (
          <ShowMoreList
            items={status.failures}
            render={(item) => (
              <li key={`m${item.mediaId}`} className={styles.listItem}>
                <div className={styles.listBody}>
                  <span className={styles.strong}>{item.programName}</span>
                  <span className={styles.muted}>
                    {programMeta({
                      startAt: item.startAt,
                      durationMs: item.durationMs,
                      channelName: item.channelName,
                    })}
                  </span>
                  <span className={styles.muted}>
                    {item.retryable ? STORE_COPY_FAILED_RETRYABLE : STORE_COPY_FAILED_GONE}
                  </span>
                </div>
                {item.retryable ? (
                  <button
                    type="button"
                    className={styles.button}
                    disabled={busyId !== null}
                    aria-busy={busyId === item.mediaId}
                    onClick={() => {
                      void retry(item.mediaId);
                    }}
                  >
                    {busyId === item.mediaId ? STORE_COPY_RETRYING_LABEL : STORE_COPY_RETRY_LABEL}
                  </button>
                ) : null}
              </li>
            )}
          />
        )}
        {more === null ? null : <p className={local.more}>{more}</p>}
        {result === null ? null : (
          <p className={styles.notice} data-tone={result.tone} data-toast="" role="status">
            {result.text}
          </p>
        )}
      </section>
    </>
  );
}
