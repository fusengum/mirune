/**
 * 番組の「スキ」ボタン。番組の詳細・再生画面・録画一覧で使う。
 *
 * `PUT`・`DELETE /api/programs/{programId}/like`を呼ぶ。
 *
 * @see docs/design/recommendations.md §13
 * @module
 */

'use client';

import { useState, useTransition } from 'react';
import { useRefreshView } from '../lib/refresh-view';
import { LIKE_LABEL, LIKE_SAVE_FAILED } from '../lib/like-messages';
import styles from './KeepButton.module.css';
import own from './LikeButton.module.css';
import roundStyles from './RoundAction.module.css';

/**
 * 「スキ」。白抜きのハートと文字「スキ」、押すと塗りのハート（文字はそのまま。
 * 状態はaria-pressed）。もう一度押すと外れる。できたら画面のデータを読み直す（おすすめは押したときにAPIが作り直す）
 */
export function LikeButton({
  programId,
  liked,
  compact = false,
  rowIcon = false,
  round = false,
}: {
  /** 対象の番組のid */
  programId: number;
  /** いま「スキ」を付けている */
  liked: boolean;
  /** 一覧の行に収まる小さいボタンにする */
  compact?: boolean;
  /** 一覧の行：スマホの幅ではハートのみのボタンにする（PCの幅は文字つき） */
  rowIcon?: boolean;
  /** イマーシブの番組の詳細：丸いアイコンのボタン（名前は丸の下）。スキのときはハートを塗る */
  round?: boolean;
}) {
  const refreshView = useRefreshView();
  const [busy, setBusy] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const working = busy || refreshing;

  const toggle = async () => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/programs/${programId}/like`, {
        method: liked ? 'DELETE' : 'PUT',
      });
      if (!response.ok) {
        setError(LIKE_SAVE_FAILED);
        return;
      }
      startRefresh(() => {
        refreshView();
      });
    } catch {
      setError(LIKE_SAVE_FAILED);
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className={`${styles.wrap} ${rowIcon ? styles.rowIcon : ''}`}>
      <button
        type="button"
        className={
          round
            ? `${roundStyles.round} ${liked ? roundStyles.likeOn : ''}`
            : `${styles.button} ${own.button} ${compact ? styles.compact : ''} ${rowIcon ? styles.iconButton : ''}`
        }
        aria-pressed={liked}
        {...(rowIcon || round ? { 'aria-label': LIKE_LABEL, title: LIKE_LABEL } : {})}
        disabled={working}
        aria-busy={working}
        onClick={() => {
          void toggle();
        }}
      >
        <svg
          className={round ? roundStyles.circle : own.heart}
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z" />
        </svg>
        <span className={round ? undefined : styles.text}>{LIKE_LABEL}</span>
      </button>
      {error === null ? null : (
        <span role="alert" className={styles.error}>
          {error}
        </span>
      )}
    </span>
  );
}
