/**
 * 「全録の設定」の区画「番組の残し方」。変換して残すか、DR（放送画質）のまま残すかを選択する。
 *
 * 全録の設定（mirakcの設定）とは別に、選択して確認したらすぐ保存する（反映も途切れもない）。
 *
 * @see docs/design/dr-store.md §6、§8
 * @module
 */
'use client';

import { type StoreMode, estimateCapacity } from '@mirune/shared/domain';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { approxBytes } from '../../lib/format';
import {
  SAVE_FAILED_TEXT,
  STORE_MODE_CHOICES,
  STORE_MODE_SAVED,
  STORE_MODE_TITLE,
  storeModeConfirmLines,
  storeModeNeedText,
} from '../../lib/settings-messages';
import { type BandStorage, type SummaryChannel, freeBytesOf } from '../../lib/settings-summary';
import { ChoiceChips } from './ChoiceChips';
import { ConfirmDialog } from './ConfirmDialog';
import styles from './Settings.module.css';

const OPTIONS = (['convert', 'dr'] as const).map((value) => ({
  value,
  label: STORE_MODE_CHOICES[value].label,
}));

/** 「番組の残し方」の区画 */
export function StoreModeCard({
  mode,
  channels,
  storages,
  queuedConverts,
  pendingStoreCopies = 0,
  disabled = false,
}: {
  /** 保存してある方式 */
  mode: StoreMode;
  /** まだ始まっていない変換待ちの番組の数（DR（放送画質）のまま残すに変えると取り下げる） */
  queuedConverts: number;
  /** DR（放送画質）を残す処理を待っている番組の数（変換して残すに変えると、変換の対象に戻る） */
  pendingStoreCopies?: number;
  /** 見積もりに使う局（編集中の値） */
  channels: readonly SummaryChannel[];
  /** 録画先と保存先（空き容量の文に使う） */
  storages: readonly BandStorage[];
  /** 操作を止める（全録の設定の保存中など） */
  disabled?: boolean;
}) {
  const router = useRouter();
  const [asking, setAsking] = useState<StoreMode | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tone: 'ok' | 'danger'; text: string } | null>(null);
  const need = (m: StoreMode) => {
    const e = estimateCapacity(channels, m);
    return approxBytes(e.ringBytes + e.convertedBytes);
  };
  const free = freeBytesOf(storages);

  const save = async (to: StoreMode) => {
    setBusy(true);
    try {
      const response = await fetch('/api/settings/store-mode', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: to }),
      });
      if (!response.ok) throw new Error(String(response.status));
      setResult({ tone: 'ok', text: STORE_MODE_SAVED });
      setAsking(null);
      router.refresh();
    } catch {
      setResult({ tone: 'danger', text: SAVE_FAILED_TEXT });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={styles.card} aria-labelledby="store-mode-heading">
      <h2 id="store-mode-heading" className={styles.cardTitle}>
        {STORE_MODE_TITLE}
      </h2>
      <ChoiceChips
        label={STORE_MODE_TITLE}
        options={OPTIONS}
        value={mode}
        disabled={disabled || busy}
        onChange={(value) => {
          if (value !== mode) setAsking(value);
        }}
      />
      <p className={styles.cardNote}>{STORE_MODE_CHOICES[mode].lead}</p>
      <p className={styles.cardNote}>{storeModeNeedText(need('convert'), need('dr'))}</p>
      {result === null ? null : (
        <p className={styles.notice} data-tone={result.tone} role="status">
          {result.text}
        </p>
      )}
      <ConfirmDialog
        open={asking !== null}
        title={STORE_MODE_TITLE}
        lines={
          asking === null
            ? []
            : storeModeConfirmLines(
                asking,
                need(asking),
                free === null ? null : approxBytes(free),
                asking === 'dr' ? queuedConverts : pendingStoreCopies,
              )
        }
        confirmLabel="変更する"
        cancelLabel="やめる"
        busy={busy}
        onConfirm={() => {
          if (asking !== null) void save(asking);
        }}
        onCancel={() => {
          setAsking(null);
        }}
      />
    </section>
  );
}
