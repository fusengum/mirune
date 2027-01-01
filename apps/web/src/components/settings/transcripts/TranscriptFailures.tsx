/**
 * 音声の文字起こしに失敗した番組の一覧（設定「音声の文字起こし」）。
 *
 * @see docs/design/transcript-search.md §7.12
 * @module
 */
'use client';

import { useState } from 'react';
import { programMeta } from '../../../lib/format';
import { SAVE_FAILED_TEXT } from '../../../lib/settings-messages';
import {
  FAILED_RETRY_BUSY_LABEL,
  FAILED_RETRY_LABEL,
  FAILED_RETRY_NONE_TEXT,
  FAILED_RETRY_STARTED_TEXT,
  failedFoldTitle,
  failedRetryAllLabel,
  failureReasonText,
} from '../../../lib/transcript-messages';
import type { TranscriptFailure } from '../../../lib/transcript-status-wire';
import { Fold } from '../Fold';
import styles from '../Settings.module.css';
import mine from './Transcripts.module.css';

/**
 * 文字起こしに失敗した番組の、たたんだ行と一覧を表示する（「変換に失敗した番組」と同じ形）。番組、日時と局、理由、やり直しのボタンを出す。
 * やり直しは`POST /api/settings/transcripts/retry`を呼ぶ（次の突き合わせで積み直される）。自動削除された番組は一覧から外れる。
 */
export function TranscriptFailures({
  items,
  totalCount,
  onChanged,
}: {
  /** 一覧に出す失敗した番組 */
  items: readonly TranscriptFailure[];
  /** 失敗した番組の総数（`items`に収まらない分を含む） */
  totalCount: number;
  /** やり直しを頼んだあとに呼ばれる。親が状況を取り直す */
  onChanged: () => void;
}) {
  // 押した番組（all＝すべて）。押している間は、ほかのボタンも押せない
  const [busy, setBusy] = useState<number | 'all' | null>(null);
  const [result, setResult] = useState<{ tone: 'ok' | 'danger'; text: string } | null>(null);

  const retry = async (target: number | 'all') => {
    setBusy(target);
    setResult(null);
    try {
      const response = await fetch('/api/settings/transcripts/retry', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(target === 'all' ? {} : { recordingId: target }),
      });
      if (!response.ok) {
        setResult({ tone: 'danger', text: SAVE_FAILED_TEXT });
        return;
      }
      const body = (await response.json().catch(() => ({}))) as { requeued?: number };
      setResult({
        tone: 'ok',
        text: body.requeued === 0 ? FAILED_RETRY_NONE_TEXT : FAILED_RETRY_STARTED_TEXT,
      });
      onChanged();
    } catch {
      setResult({ tone: 'danger', text: SAVE_FAILED_TEXT });
    } finally {
      setBusy(null);
    }
  };

  return (
    <Fold title={failedFoldTitle(totalCount)} summary="" summaryTone="danger">
      <div>
        {items.map((item) => (
          <div key={item.recordingId} className={mine.failRow}>
            <span className={mine.failBody}>
              <b>{item.programName}</b>
              <span className={mine.failMeta}>
                {programMeta({
                  startAt: new Date(item.startAt),
                  durationMs: item.programDurationMs,
                  channelName: item.channelName,
                })}
              </span>
              <span className={mine.failReason}>{failureReasonText(item.error)}</span>
            </span>
            <button
              type="button"
              className={styles.button}
              disabled={busy !== null}
              onClick={() => {
                void retry(item.recordingId);
              }}
            >
              {busy === item.recordingId ? FAILED_RETRY_BUSY_LABEL : FAILED_RETRY_LABEL}
            </button>
          </div>
        ))}
        {totalCount > 1 ? (
          <div className={mine.failAll}>
            <button
              type="button"
              className={styles.button}
              disabled={busy !== null}
              onClick={() => {
                void retry('all');
              }}
            >
              {busy === 'all' ? FAILED_RETRY_BUSY_LABEL : failedRetryAllLabel(totalCount)}
            </button>
          </div>
        ) : null}
        {result === null ? null : (
          <p className={styles.notice} data-tone={result.tone} data-toast="" role="status">
            {result.text}
          </p>
        )}
      </div>
    </Fold>
  );
}
