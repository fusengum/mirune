/**
 * 「残す時間帯」の画面のフォーム。
 *
 * 局×24時間の表で時間帯を選び、見積もりを見ながら保存する。
 *
 * @see docs/design/settings-rethink.md §5.3
 * @module
 */

'use client';

import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { type StoreMode, estimateCapacity } from '@mirune/shared/domain';
import { SAVE_FAILED_TEXT } from '../../lib/settings-messages';
import { resultSentence } from '../../lib/settings-summary';
import type { SettingsChannel } from '../../lib/settings-recording';
import { KeepEstimateCard } from './KeepEstimateCard';
import { KeepHoursGrid } from './KeepHoursGrid';
import styles from './Settings.module.css';

const ALL_HOURS = 16_777_215;

/** 残す時間帯の画面を表示する。全録する局のみを列に出す。保存しても全録は途切れない */
export function KeepHoursForm({
  channels,
  storeMode,
}: {
  /** 全局の設定（全録していない局は列に出さない） */
  channels: readonly SettingsChannel[];
  /** 番組の残し方。見積もりと文に使う */
  storeMode: StoreMode;
}) {
  const router = useRouter();
  const enabled = useMemo(() => channels.filter((c) => c.timeshiftEnabled), [channels]);
  const [masks, setMasks] = useState<Map<number, number>>(
    () => new Map(channels.map((c) => [c.id, c.keepHoursMask])),
  );
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tone: 'ok' | 'danger'; text: string } | null>(null);

  const summaryChannels = useMemo(
    () =>
      channels.map((c) => ({
        type: c.type,
        timeshiftEnabled: c.timeshiftEnabled,
        keepHoursMask: masks.get(c.id) ?? c.keepHoursMask,
        ringDays: c.ringDays,
        retentionDays: c.retentionDays,
        quality: c.quality,
        measuredGbPerHour: c.measuredGbPerHour,
        measuredConverted: c.measuredConverted,
      })),
    [channels, masks],
  );
  const estimate = useMemo(
    () => estimateCapacity(summaryChannels, storeMode),
    [summaryChannels, storeMode],
  );
  const summary = useMemo(
    () => resultSentence(summaryChannels, storeMode),
    [summaryChannels, storeMode],
  );

  const dirty = channels.some((c) => (masks.get(c.id) ?? c.keepHoursMask) !== c.keepHoursMask);

  const save = async () => {
    setBusy(true);
    setResult(null);
    try {
      const response = await fetch('/api/settings/keep-hours', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          channels: enabled.map((c) => ({ id: c.id, keepHoursMask: masks.get(c.id) ?? ALL_HOURS })),
        }),
      });
      if (!response.ok) {
        setResult({ tone: 'danger', text: SAVE_FAILED_TEXT });
        return;
      }
      setResult({ tone: 'ok', text: '残す時間帯を保存しました。全録は途切れません。' });
      router.refresh();
    } catch {
      setResult({ tone: 'danger', text: SAVE_FAILED_TEXT });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.columns}>
      <section className={styles.card} aria-label="残す時間帯の表">
        <KeepHoursGrid
          channels={enabled.map((c) => ({ id: c.id, name: c.name }))}
          masks={masks}
          disabled={busy}
          onChange={setMasks}
        />
        <div className={styles.actions}>
          <button
            type="button"
            className={`${styles.button} ${styles.primary}`}
            disabled={busy || !dirty}
            aria-busy={busy}
            onClick={() => {
              void save();
            }}
          >
            保存
          </button>
          <button
            type="button"
            className={styles.button}
            disabled={busy}
            onClick={() => {
              setMasks(new Map(enabled.map((c) => [c.id, ALL_HOURS])));
            }}
          >
            すべて残す
          </button>
          <button
            type="button"
            className={styles.button}
            disabled={busy || !dirty}
            onClick={() => {
              setMasks(new Map(channels.map((c) => [c.id, c.keepHoursMask])));
              setResult(null);
            }}
          >
            変更を取り消す
          </button>
        </div>
        {result === null ? null : (
          <p className={styles.notice} data-tone={result.tone} data-toast="" role="status">
            {result.text}
          </p>
        )}
      </section>
      <KeepEstimateCard estimate={estimate} summary={summary} storeMode={storeMode} />
    </div>
  );
}
