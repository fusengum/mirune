/**
 * 「毎回残す」「毎回残すのをやめる」のボタン。番組の詳細・再生画面・シリーズの一覧で使う。
 *
 * `PUT`・`DELETE /api/programs/{programId}/always-keep`、`/api/series/{seriesId}/always-keep`を呼ぶ。
 *
 * @module
 */

'use client';

import { useState, useTransition } from 'react';
import { useRefreshView } from '../lib/refresh-view';
import { ALWAYS_KEEP_OFF, ALWAYS_KEEP_ON, alwaysKeepMessageFor } from '../lib/series-messages';
import styles from './KeepButton.module.css';

/**
 * 「毎回残す」「毎回残すのをやめる」。シリーズの新しい回を自動で残す（人ごと）。
 * 番組の詳細・再生画面では番組から（`programId`）、一覧ではシリーズから（`seriesId`、解除のみ）操作する。
 * 外しても、すでに残した番組はそのまま残る。付けている状態と、新しい回だけが対象になることは、カードの文（SeriesNote）で伝える。
 */
export function AlwaysKeepButton({
  target,
  enabled,
  compact = false,
}: {
  /** 操作の対象。番組から（付け外し）か、シリーズから（外すのみ） */
  target: { programId: number } | { seriesId: number };
  /** いま「毎回残す」が付いているか */
  enabled: boolean;
  /** 一覧の行に収まる小さいボタンにする */
  compact?: boolean;
}) {
  const refreshView = useRefreshView();
  const [busy, setBusy] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const working = busy || refreshing;

  const url =
    'programId' in target
      ? `/api/programs/${target.programId}/always-keep`
      : `/api/series/${target.seriesId}/always-keep`;

  const toggle = async () => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(url, { method: enabled ? 'DELETE' : 'PUT' });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        setError(alwaysKeepMessageFor(body?.error));
        return;
      }
      startRefresh(() => {
        refreshView();
      });
    } catch {
      setError(alwaysKeepMessageFor(undefined));
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className={styles.wrap}>
      <button
        type="button"
        className={`${styles.button} ${compact ? styles.compact : ''}`}
        disabled={working}
        aria-busy={working}
        aria-pressed={enabled}
        onClick={() => {
          void toggle();
        }}
      >
        {enabled ? ALWAYS_KEEP_OFF : ALWAYS_KEEP_ON}
      </button>
      {error === null ? null : (
        <span role="alert" className={styles.error}>
          {error}
        </span>
      )}
    </span>
  );
}
