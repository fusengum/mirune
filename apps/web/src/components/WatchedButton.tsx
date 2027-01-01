/**
 * 「視聴済みにする」「未視聴に戻す」のボタン（`WatchedButton`）。
 *
 * 録画一覧の行と、詳細のカード（録画がある番組）で使う。`PUT`・`DELETE /api/programs/{id}/watched`を呼ぶ。
 *
 * @see docs/design/playback.md
 * @module
 */

'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import {
  MARK_UNWATCHED_LABEL,
  MARK_WATCHED_LABEL,
  WATCHED_SAVE_FAILED,
} from '../lib/watch-messages';
import styles from './KeepButton.module.css';
import { usePopKey } from './usePopKey';
import own from './WatchedButton.module.css';

/** 「視聴済みにする」「未視聴に戻す」。1つのボタンで切り替え、できたら画面のデータを読み直す（印と「続きから見る」が変わる） */
export function WatchedButton({
  programId,
  finished,
  compact = false,
  rowIcon = false,
  subject,
}: {
  /** 対象の番組のid */
  programId: number;
  /** 視聴済みか。trueなら「未視聴に戻す」を出す */
  finished: boolean;
  /** 小さい見た目にする */
  compact?: boolean;
  /** 録画一覧の行：スマホの幅ではアイコンのみのボタンにする（文字のボタンはPCの幅） */
  rowIcon?: boolean;
  /** 番組名。同じ名前のボタンが並ぶ一覧で、読み上げの名前に添える（見た目は変えない） */
  subject?: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const working = busy || refreshing;
  /** 視聴済みが変わるたびに増え、丸のチェックが弾む */
  const popKey = usePopKey(finished);

  const toggle = async () => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/programs/${programId}/watched`, {
        method: finished ? 'DELETE' : 'PUT',
      });
      if (!response.ok) {
        setError(WATCHED_SAVE_FAILED);
        return;
      }
      startRefresh(() => {
        router.refresh();
      });
    } catch {
      setError(WATCHED_SAVE_FAILED);
    } finally {
      setBusy(false);
    }
  };

  const label = finished ? MARK_UNWATCHED_LABEL : MARK_WATCHED_LABEL;
  return (
    <span className={`${styles.wrap} ${rowIcon ? styles.rowIcon : ''}`}>
      <button
        type="button"
        className={`${styles.button} ${compact ? styles.compact : ''} ${rowIcon ? `${styles.iconButton} ${styles.watchedIcon}` : ''}`}
        {...(rowIcon
          ? {
              'aria-label': subject === undefined ? label : `${subject}を${label}`,
              title: label,
              'aria-pressed': finished,
            }
          : {})}
        disabled={working}
        aria-busy={working}
        onClick={() => {
          void toggle();
        }}
      >
        {/* 2つの文言を重ねて置き、幅を長いほうにそろえる（切り替えても隣の「残す」の位置が動かない） */}
        <span className={`${own.labels} ${styles.text}`}>
          <span className={finished ? own.hidden : undefined} aria-hidden={finished}>
            {MARK_WATCHED_LABEL}
          </span>
          <span className={finished ? undefined : own.hidden} aria-hidden={!finished}>
            {MARK_UNWATCHED_LABEL}
          </span>
        </span>
        {rowIcon ? (
          <svg
            key={popKey}
            className={`${styles.icon} ${popKey > 0 ? styles.popIcon : ''}`}
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="9" />
            <path d="M8 12.5l3 3 5-6" />
          </svg>
        ) : null}
      </button>
      {error === null ? null : (
        <span role="alert" className={styles.error}>
          {error}
        </span>
      )}
    </span>
  );
}
