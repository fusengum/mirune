/**
 * 局のページの「CM解析する」のオン・オフ（切り替えるとすぐ保存する）。
 *
 * @see docs/design/cm-detection.md §4.23
 * @module
 */
'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { DETECT_LABEL, DETECT_OFF_NOTE } from '../../../lib/cm-skip-messages';
import { SAVE_FAILED_TEXT } from '../../../lib/settings-messages';
import shared from '../Settings.module.css';
import styles from './CmSkip.module.css';

/**
 * 局の「CM解析する」のオン・オフを切り替えるスイッチを表示する。切り替えるとすぐ保存する。ロゴは消えない。
 * CMスキップの局のページで使用する。
 */
export function CmDetectToggle({
  channelId,
  enabled,
}: {
  /** 対象の局のID */
  channelId: number;
  /** 保存されている現在の状態 */
  enabled: boolean;
}) {
  const router = useRouter();
  const [value, setValue] = useState(enabled);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const change = async (next: boolean) => {
    setBusy(true);
    setFailed(false);
    try {
      const response = await fetch(`/api/settings/cm-skip/channels/${channelId}/detection`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: next }),
      });
      if (!response.ok) {
        setFailed(true);
        return;
      }
      setValue(next);
      router.refresh();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.rowDetect}>
      <label className={shared.check}>
        <input
          type="checkbox"
          checked={value}
          disabled={busy}
          onChange={(event) => {
            void change(event.target.checked);
          }}
        />
        {DETECT_LABEL}
      </label>
      {value ? null : <span className={styles.rowWarning}>{DETECT_OFF_NOTE}</span>}
      {failed ? (
        <span className={shared.notice} data-tone="danger" role="status">
          {SAVE_FAILED_TEXT}
        </span>
      ) : null}
    </div>
  );
}
