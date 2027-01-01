/**
 * 個人設定の「ホームのジャンル」のカード。イマーシブのホームの「ジャンルから選択する」に出すジャンルと順を選択する。
 *
 * @see docs/design/immersive-mode.md §15
 * @module
 */
'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import {
  HOME_GENRES_AUTO_LABEL,
  HOME_GENRES_AUTO_NOTE,
  HOME_GENRES_DOWN_LABEL,
  HOME_GENRES_EMPTY,
  HOME_GENRES_MANUAL_LABEL,
  HOME_GENRES_MANUAL_NOTE,
  HOME_GENRES_NOTE,
  HOME_GENRES_SAVED,
  HOME_GENRES_SAVE_LABEL,
  HOME_GENRES_TITLE,
  HOME_GENRES_UP_LABEL,
  homeGenreMoveLabel,
} from '../../lib/home-messages';
import type { HomeGenreChoice } from '../../lib/home-genres';
import { SAVE_FAILED_TEXT } from '../../lib/settings-messages';
import styles from './Settings.module.css';
import own from './HomeGenresCard.module.css';

/**
 * 並べる順の初期値。選択済みのジャンルを保存した順に先に置き、残りは番号の順
 *
 * @param choices 選べる大分類（番号の順）
 * @param saved 保存してある大分類。nullは自動
 * @returns 並べる順の大分類の番号
 */
export function initialOrder(choices: readonly HomeGenreChoice[], saved: readonly number[] | null) {
  const first = saved ?? [];
  return [...first, ...choices.map((c) => c.lv1).filter((lv1) => !first.includes(lv1))];
}

/**
 * 並びの中で1つ動かす
 *
 * @param order 並べる順
 * @param index 動かす位置
 * @param delta -1で上、1で下
 * @returns 動かしたあとの並び。端なら同じ並び
 */
export function moveGenre(order: readonly number[], index: number, delta: -1 | 1): number[] {
  const to = index + delta;
  if (to < 0 || to >= order.length) return [...order];
  const next = [...order];
  const [item] = next.splice(index, 1);
  if (item !== undefined) next.splice(to, 0, item);
  return next;
}

/** 個人設定の「ホームのジャンル」のカード */
export function HomeGenresCard({
  choices,
  saved,
}: {
  /** 選べる大分類（番号の順） */
  choices: readonly HomeGenreChoice[];
  /** 保存してある大分類（並べる順）。nullは自動 */
  saved: readonly number[] | null;
}) {
  const router = useRouter();
  const [manual, setManual] = useState(saved !== null);
  const [order, setOrder] = useState(() => initialOrder(choices, saved));
  const [checked, setChecked] = useState<ReadonlySet<number>>(
    () => new Set(saved ?? choices.map((c) => c.lv1)),
  );
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tone: 'ok' | 'danger'; text: string } | null>(null);
  const nameOf = new Map(choices.map((c) => [c.lv1, c.name]));
  const selected = order.filter((lv1) => checked.has(lv1));
  const empty = manual && selected.length === 0;

  const save = async () => {
    setBusy(true);
    setResult(null);
    try {
      const response = await fetch('/api/me/home-genres', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ genres: manual ? selected : null }),
      });
      setResult(
        response.ok
          ? { tone: 'ok', text: HOME_GENRES_SAVED }
          : { tone: 'danger', text: SAVE_FAILED_TEXT },
      );
      if (response.ok) router.refresh();
    } catch {
      setResult({ tone: 'danger', text: SAVE_FAILED_TEXT });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={styles.card} aria-labelledby="home-genres-heading">
      <h2 id="home-genres-heading" className={styles.cardTitle}>
        {HOME_GENRES_TITLE}
      </h2>
      <p className={styles.cardNote}>{HOME_GENRES_NOTE}</p>
      <div className={own.modes} role="radiogroup" aria-labelledby="home-genres-heading">
        <label className={styles.check}>
          <input
            type="radio"
            name="home-genres-mode"
            checked={!manual}
            disabled={busy}
            onChange={() => {
              setManual(false);
            }}
          />
          {HOME_GENRES_AUTO_LABEL}
        </label>
        <label className={styles.check}>
          <input
            type="radio"
            name="home-genres-mode"
            checked={manual}
            disabled={busy}
            onChange={() => {
              setManual(true);
            }}
          />
          {HOME_GENRES_MANUAL_LABEL}
        </label>
      </div>
      <p className={styles.cardNote}>{manual ? HOME_GENRES_MANUAL_NOTE : HOME_GENRES_AUTO_NOTE}</p>
      {manual ? (
        <ol className={own.list} aria-label={HOME_GENRES_MANUAL_LABEL}>
          {order.map((lv1, index) => {
            const name = nameOf.get(lv1) ?? String(lv1);
            return (
              <li key={lv1} className={own.row}>
                <label className={`${styles.check} ${own.name}`}>
                  <input
                    type="checkbox"
                    checked={checked.has(lv1)}
                    disabled={busy}
                    onChange={(event) => {
                      const next = new Set(checked);
                      if (event.target.checked) next.add(lv1);
                      else next.delete(lv1);
                      setChecked(next);
                    }}
                  />
                  {name}
                </label>
                <button
                  type="button"
                  className={`${styles.button} ${own.move}`}
                  disabled={busy || index === 0}
                  aria-label={homeGenreMoveLabel(name, HOME_GENRES_UP_LABEL)}
                  title={HOME_GENRES_UP_LABEL}
                  onClick={() => {
                    setOrder(moveGenre(order, index, -1));
                  }}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className={`${styles.button} ${own.move}`}
                  disabled={busy || index === order.length - 1}
                  aria-label={homeGenreMoveLabel(name, HOME_GENRES_DOWN_LABEL)}
                  title={HOME_GENRES_DOWN_LABEL}
                  onClick={() => {
                    setOrder(moveGenre(order, index, 1));
                  }}
                >
                  ↓
                </button>
              </li>
            );
          })}
        </ol>
      ) : null}
      {empty ? (
        <p className={styles.notice} data-tone="warn">
          {HOME_GENRES_EMPTY}
        </p>
      ) : null}
      <div className={styles.actions}>
        <button
          type="button"
          className={`${styles.button} ${styles.primary}`}
          disabled={busy || empty}
          onClick={() => {
            void save();
          }}
        >
          {HOME_GENRES_SAVE_LABEL}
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
