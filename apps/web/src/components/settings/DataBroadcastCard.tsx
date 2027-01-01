/**
 * 「データ放送を残す」のカード。設定の変換の欄で使用する。押した時点で保存する。
 *
 * @module
 */
'use client';

import { useState } from 'react';
import {
  DATA_BROADCAST_NOTE,
  DATA_BROADCAST_OFF_DONE_TEXT,
  DATA_BROADCAST_ON_DONE_TEXT,
  DATA_BROADCAST_TITLE,
  SAVE_FAILED_TEXT,
} from '../../lib/settings-messages';
import switchStyles from '../SeriesPlaythroughSwitch.module.css';
import styles from './Settings.module.css';

/** 「データ放送を残す」の切り替え。変換の設定で、押した時点で保存する */
export function DataBroadcastCard({
  keep: initial,
}: {
  /** データ放送を残す設定の現在の値 */
  keep: boolean;
}) {
  const [keep, setKeep] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tone: 'ok' | 'danger'; text: string } | null>(null);

  const toggle = async () => {
    const next = !keep;
    setBusy(true);
    setResult(null);
    let ok = false;
    try {
      const response = await fetch('/api/settings/data-broadcast', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ keep: next }),
      });
      ok = response.ok;
    } catch {
      ok = false;
    }
    setBusy(false);
    if (!ok) {
      setResult({ tone: 'danger', text: SAVE_FAILED_TEXT });
      return;
    }
    setKeep(next);
    setResult({
      tone: 'ok',
      text: next ? DATA_BROADCAST_ON_DONE_TEXT : DATA_BROADCAST_OFF_DONE_TEXT,
    });
  };

  return (
    <section className={styles.card} aria-label={DATA_BROADCAST_TITLE}>
      <div className={styles.switchItem}>
        <span className={styles.switchText}>
          <span id="data-broadcast-label" className={styles.switchLabel}>
            {DATA_BROADCAST_TITLE}
          </span>
          <span id="data-broadcast-note" className={styles.switchNote}>
            {DATA_BROADCAST_NOTE}
          </span>
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={keep}
          aria-labelledby="data-broadcast-label"
          aria-describedby="data-broadcast-note"
          className={switchStyles.switch}
          disabled={busy}
          onClick={() => {
            void toggle();
          }}
        />
      </div>
      {result === null ? null : (
        <p className={styles.notice} data-tone={result.tone} data-toast="" role="status">
          {result.text}
        </p>
      )}
    </section>
  );
}
