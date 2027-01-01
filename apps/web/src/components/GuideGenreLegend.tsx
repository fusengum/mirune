/**
 * 番組表のジャンルの色の凡例。押すと、そのジャンルの番組だけを残して表示する。
 *
 * @see docs/design/guide.md §10.3
 * @see docs/design/reservation.md §15.3
 * @module
 */

'use client';

import { useEffect, useState } from 'react';
import { GUIDE_NOT_RECORDED_LEGEND, GUIDE_RESERVED_LEGEND } from '../lib/guide-scope';
import { type GenreTone, genreLegend } from '../lib/guide-status';
import styles from './Guide.module.css';

const SWATCH_CLASS: Record<GenreTone, string> = {
  news: styles.toneNews ?? '',
  drama: styles.toneDrama ?? '',
  variety: styles.toneVariety ?? '',
  sports: styles.toneSports ?? '',
  anime: styles.toneAnime ?? '',
  info: styles.toneInfo ?? '',
  music_movie: styles.toneMusicMovie ?? '',
  none: styles.toneNone ?? '',
};

/**
 * 番組表の色とジャンルの対応。セルの色は主なジャンル（大分類）で決まる。
 * ジャンルを押すと、そのジャンルの番組のみを残して表示する（ほかは薄くする）。もう一度押すと元に戻す。
 * 絞り込みは画面の中だけで行い、`<html data-genre-filter>`と各セルの`data-tone`をCSSで突き合わせる
 */
export function GuideGenreLegend() {
  const [filter, setFilter] = useState<GenreTone | 'reserved' | null>(null);

  useEffect(() => {
    const root = document.documentElement;
    if (filter === null) delete root.dataset.genreFilter;
    else root.dataset.genreFilter = filter;
    return () => {
      delete root.dataset.genreFilter;
    };
  }, [filter]);

  return (
    <ul className={styles.legend} aria-label="ジャンルの色">
      <li className={styles.legendTitle}>ジャンルの色</li>
      {genreLegend().map((entry) => (
        <li key={entry.tone} className={styles.legendItem}>
          <button
            type="button"
            className={styles.legendButton}
            aria-pressed={filter === entry.tone}
            onClick={() => {
              setFilter((current) => (current === entry.tone ? null : entry.tone));
            }}
            title={
              filter === entry.tone
                ? '選択すると、すべてのジャンルを表示します'
                : `選択すると、${entry.members.length > 1 ? entry.members.join('、') : entry.label}の番組のみを表示します`
            }
          >
            <span className={`${styles.swatch} ${SWATCH_CLASS[entry.tone]}`} aria-hidden="true" />
            {entry.label}
          </button>
        </li>
      ))}
      {/* 斜線の意味（録画していない番組と、番組情報のない時間帯）。色ではないので、押して絞り込むものではない */}
      <li className={`${styles.legendItem} ${styles.legendNote}`}>
        <span className={`${styles.swatch} ${styles.swatchNotRecorded}`} aria-hidden="true" />
        {GUIDE_NOT_RECORDED_LEGEND}
      </li>
      {/*
        予約した番組の枠。押すと予約した番組だけを残す（ジャンルと同じ仕組み。
        全種類・狭くと合わせて、全局の予約を一度に見る）
      */}
      <li className={styles.legendItem}>
        <button
          type="button"
          className={styles.legendButton}
          aria-pressed={filter === 'reserved'}
          onClick={() => {
            setFilter((current) => (current === 'reserved' ? null : 'reserved'));
          }}
          title={
            filter === 'reserved'
              ? '選択すると、すべての番組を表示します'
              : '選択すると、予約した番組のみを表示します'
          }
        >
          <span className={`${styles.swatch} ${styles.swatchReserved}`} aria-hidden="true" />
          {GUIDE_RESERVED_LEGEND}
        </button>
      </li>
    </ul>
  );
}
