/**
 * 再生画面の右の欄の「同じシリーズ」のカード。
 *
 * @see docs/design/series-playthrough.md §8.2
 * @module
 */
import Link from 'next/link';
import { formatStart } from '../lib/format';
import { defaultProgramFilter, programsHref } from '../lib/program-filter';
import type { NextEpisode, ProgramSeriesCard } from '../lib/series';
import type { SeriesEpisode } from '../lib/series-episodes';
import { AlwaysKeepButton } from './AlwaysKeepButton';
import { AUTO_NEXT_LABEL, NEXT_EPISODE_LABEL, OTHER_EPISODES_LABEL } from '../lib/watch-messages';
import { LinkButton } from './LinkButton';
import { SeriesNote } from './SeriesNote';
import { SeriesPlaythroughSwitch } from './SeriesPlaythroughSwitch';
import styles from './SeriesCard.module.css';
import { Thumbnail } from './Thumbnail';

/**
 * 再生画面の右の欄の「同じシリーズ」のカード。
 * 同じシリーズで再生できる回を新しい順に数本（サムネイル96×54、回の名前、日時）並べる。
 * 見出しの右に「毎回残す／毎回残すのをやめる」、見出しの下にシリーズの文、いちばん下に「すべて表示（N本）」
 * （録画一覧のシリーズの絞り込みへ）。ほかに再生できる回がないときは、呼び出し側がこのカードを出さない。
 * 連続再生（docs/design/series-playthrough.md §8.2）：次の回があれば先頭に「次の回」の行（ラベル付き）と小見出し
 * 「ほかの回」、いちばん下に「次の回を自動で再生する」の切り替え（設定と同じ値）。
 */
export function SeriesCard({
  programId,
  card,
  episodes,
  next,
  autoNext,
  from,
}: {
  /** 開いている番組（「毎回残す」はこの番組のシリーズに付ける） */
  programId: number;
  /** 番組のシリーズの情報 */
  card: ProgramSeriesCard;
  /** 再生できる回（新しい順） */
  episodes: SeriesEpisode[];
  /** 連続再生の次の回。なければnull（行と小見出しは出さない） */
  next: NextEpisode | null;
  /** 設定「次の回を自動で再生する」 */
  autoNext: boolean;
  /** 再生画面の戻る先（番組表から来たとき`guide`）。行のリンクに引き継ぐ */
  from: string | null;
}) {
  const watchHref = (mediaId: number) =>
    `/watch/${mediaId}?via=series${from === null ? '' : `&from=${from}`}`;
  // 次の回の行に出した回は、ほかの回には重ねて出さない
  const others = next === null ? episodes : episodes.filter((e) => e.programId !== next.programId);
  return (
    <section className={styles.card} aria-labelledby="series-card-title">
      <div className={styles.head}>
        <h2 id="series-card-title" className={styles.title}>
          同じシリーズ
        </h2>
        <AlwaysKeepButton target={{ programId }} enabled={card.alwaysKeep} compact />
      </div>
      <SeriesNote card={card} className={styles.note} />
      {next === null ? null : (
        <ul className={styles.list}>
          <li>
            <Link href={watchHref(next.mediaId)} className={`${styles.episode} ${styles.nextRow}`}>
              <Thumbnail mediaId={next.mediaId} hasThumbnail={next.hasThumbnail} size="small" />
              <span className={styles.text}>
                <span className={styles.name}>
                  <span className={styles.pill}>{NEXT_EPISODE_LABEL}</span>
                  {next.title}
                </span>
                <span className={styles.date}>{formatStart(next.startAt)}</span>
              </span>
            </Link>
          </li>
        </ul>
      )}
      {next !== null && others.length > 0 ? (
        <p className={styles.sub}>{OTHER_EPISODES_LABEL}</p>
      ) : null}
      <ul className={styles.list}>
        {others.map((episode) => (
          <li key={episode.programId}>
            <Link href={watchHref(episode.mediaId)} className={styles.episode}>
              <Thumbnail
                mediaId={episode.mediaId}
                hasThumbnail={episode.hasThumbnail}
                size="small"
                progress={episode.watch}
              />
              <span className={styles.text}>
                <span className={styles.name}>{episode.title}</span>
                <span className={styles.date}>{formatStart(episode.startAt)}</span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
      <div className={styles.all}>
        <LinkButton href={programsHref(defaultProgramFilter({ seriesId: card.seriesId }))}>
          すべて表示（{card.playableCount}本）
        </LinkButton>
      </div>
      <div className={styles.switchRow}>
        <span id="series-card-auto-next">{AUTO_NEXT_LABEL}</span>
        <SeriesPlaythroughSwitch
          setting="autoNext"
          checked={autoNext}
          labelledBy="series-card-auto-next"
        />
      </div>
    </section>
  );
}
