/**
 * 字幕を取り出すジャンルの選択フォーム。
 *
 * @see docs/design/caption-search.md §2.6
 * @module
 */

'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { CM_GENRE_CHOICES } from '@mirune/shared/domain';
import {
  CAPTION_GENRES_NONE_TEXT,
  CAPTION_GENRES_NOTE,
  CAPTION_GENRES_PRESET_ALL,
  CAPTION_GENRES_SAVE_LABEL,
  CAPTION_GENRES_SAVING_LABEL,
  CAPTION_GENRES_TITLE,
  captionGenresSavedText,
} from '../../../lib/caption-search-messages';
import { SAVE_FAILED_TEXT } from '../../../lib/settings-messages';
import type { CmGenreChoice } from '../../../lib/settings-cm-genres';
import { GenreChecklist } from '../GenreChecklist';
import shared from '../Settings.module.css';

/**
 * 選んだ大分類を小さい順に並べる。比べるときに順番の違いを気にしないため。
 *
 * @param values 選んだ大分類の番号
 * @returns 小さい順に並べた新しい配列
 */
const sorted = (values: readonly number[]): number[] => [...values].sort((a, b) => a - b);
/**
 * 選んだ大分類が同じか比べる。
 *
 * @param a 比べる集合
 * @param b もう一方の集合
 * @returns 順番を除いて同じならtrue
 */
const same = (a: readonly number[], b: readonly number[]): boolean =>
  sorted(a).join(',') === sorted(b).join(',');

/**
 * 字幕を取り出すジャンルの選択を表示する。このMiruneでひとつの設定。
 * 保存したあと、外したジャンルの番組の字幕は削除され、足したジャンルの番組は新しい順にさかのぼって取り出される
 */
export function CaptionGenresForm({
  choices,
  saved,
}: {
  /** 選べるジャンルの大分類 */
  choices: readonly CmGenreChoice[];
  /** 保存済みの大分類の番号 */
  saved: readonly number[];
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

  const save = async () => {
    setBusy(true);
    setResult(null);
    try {
      const response = await fetch('/api/settings/caption-search/genres', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ genres: sorted(draft) }),
      });
      if (!response.ok) {
        setResult({ tone: 'danger', text: SAVE_FAILED_TEXT });
        return;
      }
      setResult({ tone: 'ok', text: captionGenresSavedText(savedGenres, draft) });
      setSavedGenres([...draft]);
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
    <section className={shared.card} aria-labelledby="caption-genres-heading">
      <h2 id="caption-genres-heading" className={shared.cardTitle}>
        {CAPTION_GENRES_TITLE}
      </h2>
      <p className={shared.cardNote}>{CAPTION_GENRES_NOTE}</p>
      <GenreChecklist
        choices={choices}
        selected={draft}
        disabled={busy}
        labelledBy="caption-genres-heading"
        onToggle={toggle}
      />
      {draft.length === 0 ? <p className={shared.warn}>{CAPTION_GENRES_NONE_TEXT}</p> : null}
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
          {busy ? CAPTION_GENRES_SAVING_LABEL : CAPTION_GENRES_SAVE_LABEL}
        </button>
        <button
          type="button"
          className={shared.button}
          disabled={busy || same(draft, selectable)}
          onClick={() => {
            setResult(null);
            setDraft([...selectable]);
          }}
        >
          {CAPTION_GENRES_PRESET_ALL}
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
