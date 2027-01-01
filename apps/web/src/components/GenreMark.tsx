/**
 * 番組のジャンルを色付きで表示するマーカー。
 *
 * @module
 */

import { describeGenres } from '@mirune/shared/domain';
import { type GenreTone, toneOfLv1 } from '../lib/guide-status';
import styles from './GenreMark.module.css';

const TONE_CLASS: Record<GenreTone, string> = {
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
 * ジャンルのマーカー。色は番組表のセルと同じ（`--genre-*`）。
 * `all`なら放送のジャンルのすべて（大分類 / 中分類）、`primary`なら主なジャンルの大分類のみ。
 * ジャンルのない番組は何も出さない。
 */
export function GenreMark({
  genres,
  mode = 'primary',
}: {
  /** 番組のジャンル（放送の形式のまま） */
  genres: unknown;
  /** 出す範囲 */
  mode?: 'primary' | 'all';
}) {
  const list = describeGenres(genres);
  if (list.length === 0) return null;
  const shown = mode === 'all' ? list : list.slice(0, 1);
  const title = list.map((g) => g.text).join('、');
  return (
    <span className={styles.group} title={mode === 'primary' ? title : undefined}>
      {shown.map((genre) => (
        <span
          key={`${genre.lv1}-${genre.lv2}`}
          className={`${styles.mark} ${TONE_CLASS[toneOfLv1(genre.lv1)]}`}
        >
          {mode === 'all' ? genre.text : genre.major}
        </span>
      ))}
    </span>
  );
}
