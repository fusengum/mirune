/**
 * 「保存先と自動削除」の、自動削除とバックアップの設定フォーム。
 *
 * 保持期間などを保存期間の設定のAPI（`PUT /api/settings/retention`）へ保存する。
 *
 * @see docs/design/retention.md
 * @module
 */

'use client';

import { useRouter } from 'next/navigation';
import { type ReactNode, useState } from 'react';
import type { StoreMode } from '@mirune/shared/domain';
import {
  RETENTION_NOTE,
  RETENTION_NOTE_DR,
  RETENTION_SAVED_TEXT,
  SAVE_FAILED_TEXT,
} from '../../lib/settings-messages';
import type { RetentionSettings } from '../../lib/settings-retention';
import styles from './Settings.module.css';
import { SETTINGS_BACKUP_NOTE, SETTINGS_BACKUP_TITLE } from '../../lib/export-messages';

const TIMES = Array.from({ length: 48 }, (_, i) => {
  const h = String(Math.floor(i / 2)).padStart(2, '0');
  const m = i % 2 === 0 ? '00' : '30';
  return `${h}:${m}`;
});

/** 自動削除とバックアップの設定を表示する */
export function RetentionForm({
  settings,
  backups,
  storeMode = 'convert',
}: {
  /** 番組の残し方（DR（放送画質）のまま残すときは、説明の文を変える。docs/design/dr-store.md §8） */
  storeMode?: StoreMode;
  /** 現在の設定 */
  settings: RetentionSettings;
  /** バックアップの欄の下に出す、直近のバックアップ */
  backups?: ReactNode;
}) {
  const router = useRouter();
  const [draft, setDraft] = useState(settings);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tone: 'ok' | 'danger'; text: string } | null>(null);
  const set = (patch: Partial<RetentionSettings>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
  };
  const timeOptions = (value: string) => (TIMES.includes(value) ? TIMES : [...TIMES, value].sort());

  const save = async () => {
    setBusy(true);
    setResult(null);
    try {
      const response = await fetch('/api/settings/retention', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(draft),
      });
      if (!response.ok) {
        setResult({ tone: 'danger', text: SAVE_FAILED_TEXT });
        return;
      }
      setResult({ tone: 'ok', text: RETENTION_SAVED_TEXT });
      router.refresh();
    } catch {
      setResult({ tone: 'danger', text: SAVE_FAILED_TEXT });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={styles.card} aria-labelledby="retention-heading">
      <h2 id="retention-heading" className={styles.cardTitle}>
        自動削除
      </h2>
      <p className={styles.cardNote}>{storeMode === 'dr' ? RETENTION_NOTE_DR : RETENTION_NOTE}</p>
      <div className={styles.fieldRow}>
        <label className={styles.check}>
          <input
            type="checkbox"
            checked={draft.retentionEnabled}
            disabled={busy}
            onChange={(event) => {
              set({ retentionEnabled: event.target.checked });
            }}
          />
          自動削除を行う
        </label>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>空き容量のしきい値</span>
          <select
            className={styles.select}
            value={draft.freeThresholdPercent}
            disabled={busy}
            onChange={(event) => {
              set({ freeThresholdPercent: Number(event.target.value) });
            }}
          >
            {[3, 5, 10, 15, 20].map((n) => (
              <option key={n} value={n}>
                {n} %
              </option>
            ))}
          </select>
        </label>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>保持期間を過ぎた番組を削除する時刻</span>
          <select
            className={styles.select}
            value={draft.maintenanceTime}
            disabled={busy}
            onChange={(event) => {
              set({ maintenanceTime: event.target.value });
            }}
          >
            {timeOptions(draft.maintenanceTime).map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>1回に削除する上限</span>
          <select
            className={styles.select}
            value={draft.maxDeletesPerRun}
            disabled={busy}
            onChange={(event) => {
              set({ maxDeletesPerRun: Number(event.target.value) });
            }}
          >
            {[100, 200, 500, 1000].map((n) => (
              <option key={n} value={n}>
                {n}本
              </option>
            ))}
          </select>
        </label>
      </div>
      {draft.retentionEnabled ? null : (
        <p className={styles.notice} data-tone="warn">
          自動削除を停止している間は、保持期間を過ぎた番組も削除されず、空き容量が減り続けます。
        </p>
      )}

      <div className={styles.divider} />
      <h2 className={styles.cardTitle}>{SETTINGS_BACKUP_TITLE}</h2>
      <p className={styles.cardNote}>{SETTINGS_BACKUP_NOTE}</p>
      <div className={styles.fieldRow}>
        <label className={styles.check}>
          <input
            type="checkbox"
            checked={draft.backupEnabled}
            disabled={busy}
            onChange={(event) => {
              set({ backupEnabled: event.target.checked });
            }}
          />
          毎日バックアップを取る
        </label>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>時刻</span>
          <select
            className={styles.select}
            value={draft.backupTime}
            disabled={busy || !draft.backupEnabled}
            onChange={(event) => {
              set({ backupTime: event.target.value });
            }}
          >
            {timeOptions(draft.backupTime).map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>毎日のバックアップを保持する期間</span>
          <select
            className={styles.select}
            value={draft.keepDaily}
            disabled={busy || !draft.backupEnabled}
            onChange={(event) => {
              set({ keepDaily: Number(event.target.value) });
            }}
          >
            {[3, 7, 14, 30].map((n) => (
              <option key={n} value={n}>
                {n}日分
              </option>
            ))}
          </select>
        </label>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>週1回のバックアップを保持する期間</span>
          <select
            className={styles.select}
            value={draft.keepWeekly}
            disabled={busy || !draft.backupEnabled}
            onChange={(event) => {
              set({ keepWeekly: Number(event.target.value) });
            }}
          >
            {[0, 2, 4, 8, 12].map((n) => (
              <option key={n} value={n}>
                {n}週分
              </option>
            ))}
          </select>
        </label>
      </div>
      {backups}
      <div className={styles.actions}>
        <button
          type="button"
          className={`${styles.button} ${styles.primary}`}
          disabled={busy}
          aria-busy={busy}
          onClick={() => {
            void save();
          }}
        >
          保存
        </button>
      </div>
      {result === null ? null : (
        <p className={styles.notice} data-tone={result.tone} data-toast="" role="status">
          {result.text}
        </p>
      )}
    </section>
  );
}
