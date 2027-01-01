/**
 * テロップの読み取りの設定のカード（設定「テロップの読み取り」）。
 *
 * @see docs/design/transcript-search.md §8.6
 * @module
 */
'use client';

import { useState } from 'react';
import { DEFAULT_TELOP_GENRES } from '@mirune/shared/domain';
import { SAVE_FAILED_TEXT } from '../../../lib/settings-messages';
import type { CmGenreChoice } from '../../../lib/settings-cm-genres';
import {
  TELOP_ENABLED_LABEL,
  TELOP_ENABLED_NOTE,
  TELOP_ENABLED_OFF_DONE_TEXT,
  TELOP_ENABLED_ON_DONE_TEXT,
  TELOP_GENRES_LOCKED_BADGE,
  TELOP_GENRES_LOCKED_NOTE,
  TELOP_GENRES_NONE_TEXT,
  TELOP_GENRES_NOTE,
  TELOP_GENRES_PRESET,
  TELOP_GENRES_TITLE,
  TELOP_SETTINGS_TITLE,
  telopGenreConfirmLines,
  telopGenresSavedText,
} from '../../../lib/telop-messages';
import { TELOP_LOCKED_GENRES } from '../../../lib/telop-status-wire';
import {
  GENRES_SAVE_LABEL,
  GENRES_SAVING_LABEL,
  GENRE_CONFIRM_NO,
  GENRE_CONFIRM_TITLE,
  GENRE_CONFIRM_YES,
} from '../../../lib/transcript-messages';
import switchStyles from '../../SeriesPlaythroughSwitch.module.css';
import { ConfirmDialog } from '../ConfirmDialog';
import { GenreChecklist } from '../GenreChecklist';
import styles from '../Settings.module.css';
import mine from '../transcripts/Transcripts.module.css';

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
 * テロップの読み取りの設定を保存する（`PUT /api/settings/telops`）。
 *
 * @param body 変更する項目（オン・オフとジャンル）
 * @returns 保存できたら`true`。通信に失敗したときは`false`
 */
async function put(body: { enabled?: boolean; genres?: number[] }): Promise<boolean> {
  try {
    const response = await fetch('/api/settings/telops', {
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
 * 外すと読み取りの結果が消える番組の数をAPIに問い合わせる。
 *
 * @param genres 保存したあとに選んでいる大分類の番号
 * @returns 結果が消える番組の数。数えられなければ`null`（確認の文は数なしで出す）
 */
async function removeCountOf(genres: readonly number[]): Promise<number | null> {
  try {
    const response = await fetch(`/api/settings/telops?genres=${sorted(genres).join(',')}`, {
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
 * テロップの読み取りの設定を表示する。文字起こしの設定と同じ作り：
 * オン・オフは押した時点で保存する（確認なし）。ジャンルは「保存」で書き、外すジャンルがあるときは、結果が消えることを確認のダイアログで確かめる。
 * 違いは、「ニュース・報道」を選べない行にすることと、ボタンが「最初の選択に戻す」であること。
 */
export function TelopSettingsCard({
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
  // 選べない大分類は、設定に残っていても選んだ扱いにしない（保存すると外れる）
  const selectableOnly = (genres: readonly number[]) =>
    genres.filter((lv1) => !TELOP_LOCKED_GENRES.includes(lv1));
  const [savedGenres, setSavedGenres] = useState<number[]>(selectableOnly(initialGenres));
  const [draft, setDraft] = useState<number[]>(selectableOnly(initialGenres));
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
    setResult({
      tone: 'ok',
      text: next ? TELOP_ENABLED_ON_DONE_TEXT : TELOP_ENABLED_OFF_DONE_TEXT,
    });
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
    setResult({ tone: 'ok', text: telopGenresSavedText(savedGenres, draft) });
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
    setConfirm({ lines: telopGenreConfirmLines(names, count) });
  };

  const unchanged = same(draft, savedGenres);
  return (
    <section className={styles.card} aria-labelledby="telop-settings-heading">
      <h2 id="telop-settings-heading" className={styles.cardTitle}>
        {TELOP_SETTINGS_TITLE}
      </h2>
      <div className={`${styles.switchItem} ${mine.firstSwitch}`}>
        <span className={mine.switchText}>
          <span id="telop-enabled-label" className={styles.switchLabel}>
            {TELOP_ENABLED_LABEL}
          </span>
          <span id="telop-enabled-note" className={styles.switchNote}>
            {TELOP_ENABLED_NOTE}
          </span>
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-labelledby="telop-enabled-label"
          aria-describedby="telop-enabled-note"
          className={switchStyles.switch}
          disabled={busy}
          onClick={() => {
            void toggleEnabled();
          }}
        />
      </div>
      <div className={mine.sub}>
        <h3 id="telop-genres-heading" className={mine.subTitle}>
          {TELOP_GENRES_TITLE}
        </h3>
        <p className={styles.cardNote}>{TELOP_GENRES_NOTE}</p>
        <GenreChecklist
          choices={choices}
          selected={draft}
          disabled={busy}
          labelledBy="telop-genres-heading"
          lockedLv1={TELOP_LOCKED_GENRES}
          lockedBadge={TELOP_GENRES_LOCKED_BADGE}
          onToggle={(lv1, on) => {
            setResult(null);
            setDraft((prev) =>
              on ? [...prev.filter((v) => v !== lv1), lv1] : prev.filter((v) => v !== lv1),
            );
          }}
        />
        <p className={styles.cardNote}>{TELOP_GENRES_LOCKED_NOTE}</p>
        {draft.length === 0 ? <p className={styles.warn}>{TELOP_GENRES_NONE_TEXT}</p> : null}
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
            disabled={busy || same(draft, DEFAULT_TELOP_GENRES)}
            onClick={() => {
              setResult(null);
              setDraft([...DEFAULT_TELOP_GENRES]);
            }}
          >
            {TELOP_GENRES_PRESET}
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
