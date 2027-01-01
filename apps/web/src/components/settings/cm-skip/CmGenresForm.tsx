/**
 * CM解析するジャンルの選択フォーム。このMiruneでひとつの設定で、CMスキップの画面で使用する。
 *
 * @see docs/design/cm-detection.md §4.23
 * @module
 */
'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { CM_GENRE_CHOICES } from '@mirune/shared/domain';
import {
  GENRES_NONE_TEXT,
  GENRES_NOTE,
  GENRES_PRESET_ALL,
  GENRES_PRESET_COMMON,
  GENRES_SAVED_REMOVED_TEXT,
  GENRES_SAVED_TEXT,
  GENRES_SAVE_LABEL,
  GENRES_SAVING_LABEL,
  GENRES_TITLE,
} from '../../../lib/cm-skip-messages';
import { SAVE_FAILED_TEXT } from '../../../lib/settings-messages';
import type { CmGenreChoice } from '../../../lib/settings-cm-genres';
import { GenreChecklist } from '../GenreChecklist';
import shared from '../Settings.module.css';

/**
 * 大分類の番号を小さい順に並べた配列にする。比べるときに順番の違いを気にしないため。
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
 * CM解析するジャンルの選択を表示する。このMiruneでひとつの設定。
 * 保存したあと、外したジャンルの順番待ちは取り消される（解析し終えた番組の結果は残る）。
 */
export function CmGenresForm({
  choices,
  saved,
  commonGenres,
}: {
  /** 選択できるジャンルの一覧 */
  choices: readonly CmGenreChoice[];
  /** 保存されている大分類の番号 */
  saved: readonly number[];
  /** 「よく視聴するジャンルのみ」で選択する大分類の番号 */
  commonGenres: readonly number[];
}) {
  const router = useRouter();
  const [savedGenres, setSavedGenres] = useState<number[]>([...saved]);
  const [draft, setDraft] = useState<number[]>([...saved]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tone: 'ok' | 'danger'; text: string } | null>(null);

  const toggle = (lv1: number, on: boolean) => {
    setResult(null);
    setDraft((prev) =>
      on ? [...prev.filter((v) => v !== lv1), lv1] : prev.filter((v) => v !== lv1),
    );
  };
  const choose = (genres: readonly number[]) => {
    setResult(null);
    setDraft([...genres]);
  };

  const save = async () => {
    setBusy(true);
    setResult(null);
    try {
      const response = await fetch('/api/settings/cm-skip/genres', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ genres: sorted(draft) }),
      });
      if (!response.ok) {
        setResult({ tone: 'danger', text: SAVE_FAILED_TEXT });
        return;
      }
      const removed = savedGenres.some((lv1) => !draft.includes(lv1));
      setSavedGenres([...draft]);
      setResult({ tone: 'ok', text: removed ? GENRES_SAVED_REMOVED_TEXT : GENRES_SAVED_TEXT });
      router.refresh();
    } catch {
      setResult({ tone: 'danger', text: SAVE_FAILED_TEXT });
    } finally {
      setBusy(false);
    }
  };

  const unchanged = same(draft, savedGenres);
  const selectable = CM_GENRE_CHOICES as readonly number[];
  return (
    <section className={shared.card} aria-labelledby="cm-genres-heading">
      <h2 id="cm-genres-heading" className={shared.cardTitle}>
        {GENRES_TITLE}
      </h2>
      <p className={shared.cardNote}>{GENRES_NOTE}</p>
      <GenreChecklist
        choices={choices}
        selected={draft}
        disabled={busy}
        labelledBy="cm-genres-heading"
        onToggle={toggle}
      />
      {draft.length === 0 ? <p className={shared.warn}>{GENRES_NONE_TEXT}</p> : null}
      <div className={shared.actions}>
        <button
          type="button"
          className={`${shared.button} ${shared.primary}`}
          disabled={busy || unchanged}
          aria-busy={busy}
          onClick={() => {
            void save();
          }}
        >
          {busy ? GENRES_SAVING_LABEL : GENRES_SAVE_LABEL}
        </button>
        <button
          type="button"
          className={shared.button}
          disabled={busy || same(draft, commonGenres)}
          onClick={() => {
            choose(commonGenres);
          }}
        >
          {GENRES_PRESET_COMMON}
        </button>
        <button
          type="button"
          className={shared.button}
          disabled={busy || same(draft, selectable)}
          onClick={() => {
            choose(selectable);
          }}
        >
          {GENRES_PRESET_ALL}
        </button>
      </div>
      {result === null ? null : (
        <p className={shared.notice} data-tone={result.tone} data-toast="" role="status">
          {result.text}
        </p>
      )}
    </section>
  );
}
