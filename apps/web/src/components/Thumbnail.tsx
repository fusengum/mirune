/**
 * 番組のサムネイル（`Thumbnail`）と、画像のURLを作る`thumbnailUrl`。
 *
 * 録画一覧、ホーム、イマーシブのカード・詳細で使う。画像は`GET /api/thumbnails/{mediaId}`から読む。
 *
 * @see docs/design/thumbnails.md
 * @module
 */

import type { ReactNode } from 'react';
import { progressBarLabel, watchPercent } from '../lib/watch-messages';
import type { WatchProgress } from '../lib/watch-resume';
import styles from './Thumbnail.module.css';

/** 作り方を変えたら上げる。ブラウザが古い絵を1日持っているので、URLを変えて読み直させる */
const THUMBNAIL_VERSION = 2;

/**
 * サムネイルの画像のURL（イマーシブのカードと詳細の絵も同じものを使う）。
 *
 * @param mediaId 映像の実体（media）のid
 * @returns 画像のURL。作り方のバージョンをクエリに付ける
 */
export const thumbnailUrl = (mediaId: number): string =>
  `/api/thumbnails/${mediaId}?v=${THUMBNAIL_VERSION}`;

/**
 * サムネイル。あれば画像、なければ無地の枠（再生のアイコン）。
 * 画像は認証つきの口から配るので、next/imageの最適化は使わない。
 */
export function Thumbnail({
  mediaId,
  hasThumbnail,
  size = 'row',
  progress = null,
  playMark = true,
  children,
}: {
  /** 映像の実体（media）のid。画像のURLに使う */
  mediaId: number;
  /** 画像があるか。ないときは無地の枠にする */
  hasThumbnail: boolean;
  /** 大きさ。録画一覧の行（既定）、詳細などの大きいもの、小さいもの */
  size?: 'row' | 'open' | 'small';
  /** 自分の続きから再生の状態。見ている途中なら下端に見た割合のバーを出す（見終わった番組は出さない） */
  progress?: WatchProgress | null;
  /** 画像がないときの枠に、再生のアイコン（三角）を出す。再生できない番組（放送前、録画していない）ではfalse */
  playMark?: boolean;
  /** 画像の上に重ねる印（録画一覧の行の、状態と映像の種類） */
  children?: ReactNode;
}) {
  return (
    <span
      className={`${styles.thumb} ${size === 'open' ? styles.open : ''} ${size === 'small' ? styles.small : ''}`}
    >
      {hasThumbnail ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={thumbnailUrl(mediaId)} alt="" loading="lazy" decoding="async" />
      ) : playMark ? (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M9 7l8 5-8 5z" fill="currentColor" />
        </svg>
      ) : null}
      {progress === null || progress.finished ? null : (
        <span className={styles.progress} role="img" aria-label={progressBarLabel(progress)}>
          <span
            className={styles.progressFill}
            style={{ width: `${watchPercent(progress.ratio)}%` }}
          />
        </span>
      )}
      {children}
    </span>
  );
}
