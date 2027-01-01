/**
 * 変換に失敗した番組の一覧と「変換をやり直す」。設定の「処理の状況」で使用する。
 *
 * @see docs/design/convert-failed-dr.md
 * @module
 */
'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import {
  CONVERT_FAILURES_NOTE,
  CONVERT_FAILURES_TITLE,
  CONVERT_RETRY_ALREADY_TEXT,
  CONVERT_RETRY_BUSY_LABEL,
  CONVERT_RETRY_FAILED_TEXT,
  CONVERT_RETRY_GONE_TEXT,
  CONVERT_RETRY_LABEL,
  CONVERT_RETRY_NOT_FAILED_TEXT,
  CONVERT_RETRY_STARTED_TEXT,
} from '../../lib/convert-failure-messages';
import styles from './Settings.module.css';

/** 変換に失敗した番組の1件 */
export interface ConvertFailureItem {
  /** 録画ID */
  mediaId: number;
  /** 番組名 */
  programName: string;
  /** 日時と局名（例：11/5（木）21:00（60分） 局名） */
  meta: string;
  /** 言い換えた失敗の理由 */
  reason: string;
  /** DR（放送画質）を残す処理の状態の文。残す対象でなければnull */
  note: string | null;
}

/**
 * 変換に失敗した番組（DR（放送画質）が残っているもの）の一覧と、「変換をやり直す」。
 * 押すと変換待ちに戻り、録画サーバーが変換のキューに積み直す。結果は画面を読み直して確認する。
 */
export function ConvertFailuresPanel({
  items,
  embedded = false,
}: {
  /** 失敗した番組 */
  items: readonly ConvertFailureItem[];
  /** 折りたたみの行（Fold）の中に置く。枠と見出しは出さない（見出しは折りたたみの行の見出し） */
  embedded?: boolean;
}) {
  const router = useRouter();
  const [busyId, setBusyId] = useState<number | null>(null);
  const [result, setResult] = useState<{ tone: 'ok' | 'danger'; text: string } | null>(null);

  if (items.length === 0) return null;

  const retry = async (mediaId: number) => {
    setBusyId(mediaId);
    setResult(null);
    try {
      const response = await fetch(`/api/status/convert-failures/${mediaId}/retry`, {
        method: 'POST',
      });
      if (response.ok) {
        const body = (await response.json().catch(() => ({}))) as { requeued?: boolean };
        setResult({
          tone: 'ok',
          text: body.requeued === false ? CONVERT_RETRY_ALREADY_TEXT : CONVERT_RETRY_STARTED_TEXT,
        });
      } else {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        setResult({
          tone: 'danger',
          text:
            body.error === 'gone'
              ? CONVERT_RETRY_GONE_TEXT
              : body.error === 'not_failed'
                ? CONVERT_RETRY_NOT_FAILED_TEXT
                : CONVERT_RETRY_FAILED_TEXT,
        });
      }
      router.refresh();
    } catch {
      setResult({ tone: 'danger', text: CONVERT_RETRY_FAILED_TEXT });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section
      className={embedded ? styles.embedded : styles.card}
      aria-labelledby={embedded ? undefined : 'convert-failures-heading'}
      aria-label={embedded ? CONVERT_FAILURES_TITLE : undefined}
    >
      {embedded ? null : (
        <h2 id="convert-failures-heading" className={styles.cardTitle}>
          {CONVERT_FAILURES_TITLE}
        </h2>
      )}
      <p className={styles.cardNote}>{CONVERT_FAILURES_NOTE}</p>
      <ul className={styles.list}>
        {items.map((item) => (
          <li key={item.mediaId} className={styles.listItem}>
            <div className={styles.listBody}>
              <span className={styles.strong}>{item.programName}</span>
              <span className={styles.muted}>{item.meta}</span>
              <span className={styles.danger}>{item.reason}</span>
              {item.note === null ? null : <span className={styles.muted}>{item.note}</span>}
            </div>
            <button
              type="button"
              className={styles.button}
              disabled={busyId !== null}
              onClick={() => {
                void retry(item.mediaId);
              }}
            >
              {busyId === item.mediaId ? CONVERT_RETRY_BUSY_LABEL : CONVERT_RETRY_LABEL}
            </button>
          </li>
        ))}
      </ul>
      {result === null ? null : (
        <p className={styles.notice} data-tone={result.tone} data-toast="" role="status">
          {result.text}
        </p>
      )}
    </section>
  );
}
