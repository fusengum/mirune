/**
 * 「処理の状況」の「録画のバックアップ」の区画（バックアップ先が1つ以上あるときのみ）。
 *
 * コピー中・バックアップ待ち・失敗の本数と、コピー中の番組の進み具合、バックアップ先ごとの失敗の本数を出す。
 * 全録の書き込みが遅れていてコピーを一時停止しているときは、その旨を出す。失敗の「再実行」は管理者のみ。
 *
 * @see docs/design/export.md §8.2
 * @module
 */

'use client';

import Link from 'next/link';
import { useState } from 'react';
import { percentText } from '../../lib/convert-status-messages';
import {
  ACTION_FAILED_TEXT,
  EXPORT_PAGE_PATH,
  PROCESSING_ACTIVE_EMPTY,
  PROCESSING_ACTIVE_TITLE,
  PROCESSING_FAILED_EMPTY,
  PROCESSING_FAILED_NOTE,
  PROCESSING_FAILED_TITLE,
  PROCESSING_HOLD_TEXT,
  PROCESSING_NOTE,
  PROCESSING_RETRYING_LABEL,
  PROCESSING_RETRY_LABEL,
  PROCESSING_SETTINGS_LINK,
  activeDetailText,
  failedTargetText,
  retriedText,
} from '../../lib/export-messages';
import type { ExportProcessingStatus } from '../../lib/export-status-wire';
import { programMeta } from '../../lib/format';
import local from './ProcessingStatus.module.css';
import styles from './Settings.module.css';

/** 「録画のバックアップ」の区画を表示する（{@link ProcessingStatusView}の中で使う） */
export function ExportProcessingSection({
  status,
  canRetry,
  onChanged,
}: {
  /** コピー中・待ち・失敗 */
  status: ExportProcessingStatus;
  /** 失敗の再実行と、設定のページへのリンクを出す（管理者） */
  canRetry: boolean;
  /** 再実行のあと、画面の状況を取り直すのに呼ぶ */
  onChanged: () => void;
}) {
  const [busyId, setBusyId] = useState<number | null>(null);
  const [result, setResult] = useState<{ tone: 'ok' | 'danger'; text: string } | null>(null);
  if (!status.visible) return null;

  const retry = async (targetId: number) => {
    setBusyId(targetId);
    setResult(null);
    try {
      const response = await fetch(`/api/settings/export/targets/${targetId}/retry`, {
        method: 'POST',
      });
      const body = (await response.json().catch(() => ({}))) as { count?: unknown };
      setResult(
        response.ok && typeof body.count === 'number'
          ? { tone: 'ok', text: retriedText(body.count) }
          : { tone: 'danger', text: ACTION_FAILED_TEXT },
      );
      onChanged();
    } catch {
      setResult({ tone: 'danger', text: ACTION_FAILED_TEXT });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <p className={styles.cardNote}>{PROCESSING_NOTE}</p>
      {status.held ? (
        <p className={styles.notice} data-tone="warn" role="status">
          {PROCESSING_HOLD_TEXT}
        </p>
      ) : null}
      <section className={local.block} aria-labelledby="export-active-heading">
        <h3 id="export-active-heading" className={local.blockTitle}>
          {PROCESSING_ACTIVE_TITLE}
        </h3>
        {status.active.length === 0 ? (
          <p className={styles.muted}>{PROCESSING_ACTIVE_EMPTY}</p>
        ) : (
          <ul className={styles.list}>
            {status.active.map((item) => (
              <li key={`t${item.targetId}-m${item.mediaId}`} className={local.item}>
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
                    aria-label={`${item.programName}のバックアップの進み具合`}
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
                <div className={local.detail}>
                  <span>{activeDetailText(item.targetName, item.broadcast)}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className={local.block} aria-labelledby="export-failed-heading">
        <h3 id="export-failed-heading" className={local.blockTitle}>
          {PROCESSING_FAILED_TITLE}
        </h3>
        {status.failures.length === 0 ? (
          <p className={styles.muted}>{PROCESSING_FAILED_EMPTY}</p>
        ) : (
          <>
            <p className={styles.cardNote}>{PROCESSING_FAILED_NOTE}</p>
            <ul className={styles.list}>
              {status.failures.map((item) => (
                <li key={`t${item.targetId}`} className={styles.listItem}>
                  <div className={styles.listBody}>
                    <span className={styles.strong}>
                      {failedTargetText(item.targetName, item.count)}
                    </span>
                  </div>
                  {canRetry ? (
                    <button
                      type="button"
                      className={styles.button}
                      disabled={busyId !== null}
                      aria-busy={busyId === item.targetId}
                      onClick={() => {
                        void retry(item.targetId);
                      }}
                    >
                      {busyId === item.targetId
                        ? PROCESSING_RETRYING_LABEL
                        : PROCESSING_RETRY_LABEL}
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          </>
        )}
        {result === null ? null : (
          <p className={styles.notice} data-tone={result.tone} data-toast="" role="status">
            {result.text}
          </p>
        )}
        {canRetry ? (
          <div className={styles.actions}>
            <Link href={EXPORT_PAGE_PATH} className={styles.button}>
              {PROCESSING_SETTINGS_LINK}
            </Link>
          </div>
        ) : null}
      </section>
    </>
  );
}
