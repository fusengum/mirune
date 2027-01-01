/**
 * イマーシブのホーム（`ImmersiveHome`）。
 *
 * ホーム（`/`）のイマーシブの表示で使う。
 *
 * @see docs/design/immersive-mode.md §13.2、§15
 * @module
 */

import Link from 'next/link';
import type { CSSProperties } from 'react';
import type {
  HomeAlert,
  HomeRow,
  ImmersiveCard,
  ImmersiveHomeModel,
} from '../../lib/immersive-home';
import { GENRE_SECTION_NOTE, GENRE_SECTION_TITLE, genreCountText } from '../../lib/home-messages';
import { DismissAlertButton } from '../DismissAlertButton';
import { HeroCarousel } from './HeroCarousel';
import { EmptyState } from '../EmptyState';
import styles from './ImmersiveHome.module.css';
import { ImmersiveRow } from './ImmersiveRow';
import { ProgramArt } from './ProgramArt';

/** 順に現れる動きの順番（最大9） */
const STAGGER_MAX = 9;
const stagger = (index: number): CSSProperties =>
  ({ '--i': Math.min(index, STAGGER_MAX) }) as CSSProperties;

function Card({ card }: { card: ImmersiveCard }) {
  return (
    <li className={styles.item}>
      <Link href={card.href} className={styles.card}>
        <ProgramArt
          mediaId={card.mediaId}
          hasThumbnail={card.hasThumbnail}
          tone={card.tone}
          label={card.title}
        >
          {card.channelLogo === null ? (
            <span className={styles.channel}>{card.channelName}</span>
          ) : (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              className={styles.channelLogo}
              src={card.channelLogo}
              alt={card.channelName}
              decoding="async"
            />
          )}
          {card.badge === null ? null : <span className={styles.badge}>{card.badge}</span>}
          <span className={styles.info} aria-hidden="true">
            <span>{card.when}</span>
            <span className={styles.infoSub}>{card.hint}</span>
          </span>
          {card.progressPercent === null ? null : (
            <span
              className={styles.progress}
              role="img"
              aria-label={`視聴の進み具合${card.progressPercent} %`}
            >
              <span className={styles.progressFill} style={{ width: `${card.progressPercent}%` }} />
            </span>
          )}
        </ProgramArt>
        <span className={styles.title}>{card.title}</span>
        <span className={styles.sub}>{card.sub}</span>
      </Link>
    </li>
  );
}

function Row({ row, index }: { row: HomeRow; index: number }) {
  const id = `immersive-row-${row.id}`;
  return (
    <>
      {row.genre?.first ? (
        <div className={styles.genreSection} style={stagger(index)}>
          <h2 className={styles.genreSectionTitle}>{GENRE_SECTION_TITLE}</h2>
          <span className={styles.genreSectionNote}>{GENRE_SECTION_NOTE}</span>
        </div>
      ) : null}
      <section className={styles.row} aria-labelledby={id} style={stagger(index)}>
        <h2 id={id} className={styles.rowTitle}>
          {row.genre ? (
            <span className={styles.genreDot} data-tone={row.genre.tone} aria-hidden="true" />
          ) : null}
          {row.title}
          {row.genre ? (
            <span className={styles.genreCount}>{genreCountText(row.genre.count)}</span>
          ) : null}
        </h2>
        <ImmersiveRow title={row.title} wide={row.wide}>
          {row.cards.map((card) => (
            <Card key={card.programId} card={card} />
          ))}
        </ImmersiveRow>
      </section>
    </>
  );
}

/**
 * イマーシブのホーム。
 * 上に看板（おすすめの上位を切り替える。静止画をゆっくり拡大・移動）、下に横に流れる行。空の行は出さない。
 * 動きはCSSのアニメーション（ページに入ったときのみ。自動の更新では動かさない）
 */
export function ImmersiveHome({
  home,
  alert,
  emptyText,
}: {
  /** 看板と行の内容 */
  home: ImmersiveHomeModel;
  /** 上に出す異常の知らせ。なければnull */
  alert: HomeAlert | null;
  /** 行が1つもないときに出す文 */
  emptyText: string;
}) {
  return (
    <div className={styles.page}>
      {alert === null ? null : (
        <p className={styles.alert} role="alert">
          {alert.text}
          <Link href={alert.href} className={styles.alertLink}>
            {alert.label}
          </Link>
          {alert.dismissKeys.length > 0 ? (
            <DismissAlertButton keys={alert.dismissKeys} className={styles.alertDismiss} />
          ) : null}
        </p>
      )}
      {home.heroes.length === 0 ? null : <HeroCarousel heroes={home.heroes} />}
      {home.rows.length === 0 ? (
        <div className={styles.empty}>
          <EmptyState>{emptyText}</EmptyState>
        </div>
      ) : (
        <div className={styles.rows} data-hero={home.hero === null ? undefined : ''}>
          {home.rows.map((row, index) => (
            <Row key={row.id} row={row} index={index} />
          ))}
        </div>
      )}
    </div>
  );
}
