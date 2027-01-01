/**
 * 音声の文字起こしの設定のカード（設定「音声の文字起こし」）。
 *
 * @see docs/design/transcript-search.md §7.12
 * @module
 */
'use client';

import { useState } from 'react';
import { CM_GENRE_CHOICES } from '@mirune/shared/domain';
import { SAVE_FAILED_TEXT } from '../../../lib/settings-messages';
import type { CmGenreChoice } from '../../../lib/settings-cm-genres';
import {
  ENABLED_LABEL,
  ENABLED_NOTE,
  ENABLED_OFF_DONE_TEXT,
  ENABLED_ON_DONE_TEXT,
  GENRES_NONE_TEXT,
  GENRES_NOTE,
  GENRES_PRESET_ALL,
  GENRES_SAVE_LABEL,
  GENRES_SAVING_LABEL,
  GENRES_TITLE,
  GENRE_CONFIRM_NO,
  GENRE_CONFIRM_TITLE,
  GENRE_CONFIRM_YES,
  SETTINGS_TITLE,
  genreConfirmLines,
  genresSavedText,
} from '../../../lib/transcript-messages';
import switchStyles from '../../SeriesPlaythroughSwitch.module.css';
import { ConfirmDialog } from '../ConfirmDialog';
import { GenreChecklist } from '../GenreChecklist';
import styles from '../Settings.module.css';
import mine from './Transcripts.module.css';

/**
 * 大分類の番号を小さい順に並べた配列にする。
 *
 * @param values 大分類の番号
 * @returns 昇順にした新しい配列
 */
const sorted = (values: readonly number[]): number[] => [...values].sort((a, b) => a - b);
/**
 * 2つの大分類の選択が、順番を除いて同じかを返す。
 *
 * @param a 一方の選択
 * @param b もう一方の選択
 * @returns 同じなら`true`
 */
const same = (a: readonly number[], b: readonly number[]): boolean =>
  sorted(a).join(',') === sorted(b).join(',');

/**
 * 文字起こしの設定を保存する（`PUT /api/settings/transcripts`）。
 *
 * @param body 変更する項目（オン・オフとジャンル）
 * @returns 保存できたら`true`。通信に失敗したときは`false`
 */
async function put(body: { enabled?: boolean; genres?: number[] }): Promise<boolean> {
  try {
    const response = await fetch('/api/settings/transcripts', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * 外すと文字起こしの結果が消える番組の数をAPIに問い合わせる。
 *
 * @param genres 保存したあとに選んでいる大分類の番号
 * @returns 結果が消える番組の数。数えられなければ`null`（確認の文は数なしで出す）
 */
async function removeCountOf(genres: readonly number[]): Promise<number | null> {
  try {
    const response = await fetch(`/api/settings/transcripts?genres=${sorted(genres).join(',')}`, {
      cache: 'no-store',
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { removeCount?: number };
    return typeof body.removeCount === 'number' ? body.removeCount : null;
  } catch {
    return null;
  }
}

/**
 * 文字起こしの設定を表示する。
 * オン・オフは押した時点で保存する（確認なし）。ジャンルは「保存」で書き、外すジャンルがあるときは、結果が消えることを
 * 確認のダイアログで確かめる（文字起こしのやり直しには何時間もかかるため）。足すだけのときは確認しない。
 *
 * @see docs/design/transcript-search.md §7.5
 */
export function TranscriptSettingsCard({
  choices,
  enabled: initialEnabled,
  genres: initialGenres,
  onSaved,
}: {
  /** 選択できるジャンルの一覧 */
  choices: readonly CmGenreChoice[];
  /** 保存されているオン・オフ */
  enabled: boolean;
  /** 保存されている大分類の番号 */
  genres: readonly number[];
  /** 保存したあとに呼ばれる。親が状況を取り直す */
  onSaved: () => void;
}) {
  const [enabled, setEnabled] = useState(initialEnabled);
  const [savedGenres, setSavedGenres] = useState<number[]>([...initialGenres]);
  const [draft, setDraft] = useState<number[]>([...initialGenres]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tone: 'ok' | 'danger'; text: string } | null>(null);
  const [confirm, setConfirm] = useState<{ lines: string[] } | null>(null);

  const toggleEnabled = async () => {
    const next = !enabled;
    setBusy(true);
    setResult(null);
    const ok = await put({ enabled: next });
    setBusy(false);
    if (!ok) {
      setResult({ tone: 'danger', text: SAVE_FAILED_TEXT });
      return;
    }
    setEnabled(next);
    setResult({ tone: 'ok', text: next ? ENABLED_ON_DONE_TEXT : ENABLED_OFF_DONE_TEXT });
    onSaved();
  };

  const saveGenres = async () => {
    setBusy(true);
    setConfirm(null);
    const ok = await put({ genres: sorted(draft) });
    setBusy(false);
    if (!ok) {
      setResult({ tone: 'danger', text: SAVE_FAILED_TEXT });
      return;
    }
    setResult({ tone: 'ok', text: genresSavedText(savedGenres, draft) });
    setSavedGenres([...draft]);
    onSaved();
  };

  const askSave = async () => {
    const removed = savedGenres.filter((lv1) => !draft.includes(lv1));
    if (removed.length === 0) {
      await saveGenres();
      return;
    }
    setBusy(true);
    setResult(null);
    const count = await removeCountOf(draft);
    setBusy(false);
    const names = removed.map((lv1) => choices.find((c) => c.lv1 === lv1)?.name ?? '');
    setConfirm({ lines: genreConfirmLines(names, count) });
  };

  const unchanged = same(draft, savedGenres);
  const selectable = CM_GENRE_CHOICES as readonly number[];
  return (
    <section className={styles.card} aria-labelledby="transcript-settings-heading">
      <h2 id="transcript-settings-heading" className={styles.cardTitle}>
        {SETTINGS_TITLE}
      </h2>
      <div className={`${styles.switchItem} ${mine.firstSwitch}`}>
        <span className={mine.switchText}>
          <span id="transcript-enabled-label" className={styles.switchLabel}>
            {ENABLED_LABEL}
          </span>
          <span id="transcript-enabled-note" className={styles.switchNote}>
            {ENABLED_NOTE}
          </span>
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-labelledby="transcript-enabled-label"
          aria-describedby="transcript-enabled-note"
          className={switchStyles.switch}
          disabled={busy}
          onClick={() => {
            void toggleEnabled();
          }}
        />
      </div>
      <div className={mine.sub}>
        <h3 id="transcript-genres-heading" className={mine.subTitle}>
          {GENRES_TITLE}
        </h3>
        <p className={styles.cardNote}>{GENRES_NOTE}</p>
        <GenreChecklist
          choices={choices}
          selected={draft}
          disabled={busy}
          labelledBy="transcript-genres-heading"
          onToggle={(lv1, on) => {
            setResult(null);
            setDraft((prev) =>
              on ? [...prev.filter((v) => v !== lv1), lv1] : prev.filter((v) => v !== lv1),
            );
          }}
        />
        {draft.length === 0 ? <p className={styles.warn}>{GENRES_NONE_TEXT}</p> : null}
        <div className={styles.actions}>
          <button
            type="button"
            className={`${styles.button} ${styles.primary}`}
            disabled={busy || unchanged}
            aria-busy={busy}
            onClick={() => {
              void askSave();
            }}
          >
            {busy ? GENRES_SAVING_LABEL : GENRES_SAVE_LABEL}
          </button>
          <button
            type="button"
            className={styles.button}
            disabled={busy || same(draft, selectable)}
            onClick={() => {
              setResult(null);
              setDraft([...selectable]);
            }}
          >
            {GENRES_PRESET_ALL}
          </button>
        </div>
        {result === null ? null : (
          <p className={styles.notice} data-tone={result.tone} data-toast="" role="status">
            {result.text}
          </p>
        )}
      </div>
      <ConfirmDialog
        open={confirm !== null}
        title={GENRE_CONFIRM_TITLE}
        lines={confirm?.lines ?? []}
        confirmLabel={GENRE_CONFIRM_YES}
        cancelLabel={GENRE_CONFIRM_NO}
        busy={busy}
        onConfirm={() => {
          void saveGenres();
        }}
        onCancel={() => {
          setConfirm(null);
        }}
      />
    </section>
  );
}
