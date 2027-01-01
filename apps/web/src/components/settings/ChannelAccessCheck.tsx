/**
 * 「契約を確認する」のボタンと結果。設定の「マシンとチューナー」で使用する。
 *
 * @see docs/design/paid-channels-remote-card.md §2.3
 * @module
 */
'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import {
  ACCESS_CHECK_BUTTON,
  ACCESS_CHECK_FAILED,
  ACCESS_CHECK_LEAD,
  ACCESS_CHECK_RUNNING,
  accessCheckResult,
} from '../../lib/channel-access-messages';
import { formatStart } from '../../lib/format';
import type { ChannelAccessSummary } from '../../lib/signals';
import styles from './Settings.module.css';

const POLL_MS = 5_000;
/** 確かめが終わらないときに待つのをやめるまで（中継器が20ほどで数分） */
const POLL_LIMIT_MS = 15 * 60_000;

/**
 * 「契約を確認する」のボタン。押すとcoordinatorに確かめを頼み、終わるまで数秒ごとに結果を読む。
 * 終わったら画面を読み直して、局の「￥」を新しくする。
 */
export function ChannelAccessCheck({
  initial,
}: {
  /** 画面を開いた時点の確かめの要約。まだ確かめていないときはnull */
  initial: ChannelAccessSummary | null;
}) {
  const router = useRouter();
  const [summary, setSummary] = useState(initial);
  const [waiting, setWaiting] = useState(initial?.running === true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!waiting) return;
    const startedAt = Date.now();
    let stopped = false;
    const timer = setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void fetch('/api/settings/channel-access')
        .then((r) =>
          r.ok ? (r.json() as Promise<{ summary: ChannelAccessSummary | null }>) : null,
        )
        .then((body) => {
          if (stopped || body === null) return;
          setSummary(body.summary);
          const done =
            body.summary !== null &&
            !body.summary.running &&
            (body.summary.at ?? 0) >= startedAt - POLL_MS;
          if (done || Date.now() - startedAt > POLL_LIMIT_MS) {
            setWaiting(false);
            router.refresh();
          }
        })
        .catch(() => undefined);
    }, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [waiting, router]);

  const start = () => {
    setFailed(false);
    void fetch('/api/settings/channel-access', { method: 'POST' })
      .then((r) => {
        if (r.ok) setWaiting(true);
        else setFailed(true);
      })
      .catch(() => {
        setFailed(true);
      });
  };

  return (
    <div className={styles.accessCheck}>
      <button type="button" className={styles.button} onClick={start} disabled={waiting}>
        {waiting ? ACCESS_CHECK_RUNNING : ACCESS_CHECK_BUTTON}
      </button>
      <p className={styles.cardNote} aria-live="polite">
        {ACCESS_CHECK_LEAD}
        {summary?.at == null || waiting
          ? ''
          : `前回の確認：${formatStart(new Date(summary.at))}。${accessCheckResult(summary)}`}
        {failed ? ACCESS_CHECK_FAILED : ''}
      </p>
    </div>
  );
}
