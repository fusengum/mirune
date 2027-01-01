/**
 * イマーシブの番組の絵（`ProgramArt`）。
 *
 * ホームのカード、詳細の大きな絵、同じシリーズのカードで使う。
 *
 * @see docs/design/immersive-mode.md §11
 * @module
 */

import type { ReactNode } from 'react';
import type { GenreTone } from '../../lib/guide-status';
import { thumbnailUrl } from '../Thumbnail';
import styles from './ProgramArt.module.css';

/**
 * イマーシブの番組の絵（16:9）。ホームのカード・詳細の大きな絵・同じシリーズのカードで同じ作りにして、
 * 絵が形を変えてつながる遷移は付けない。
 * サムネイルは通常の表示と同じ画像（変換のときに作る）。ない番組（DRのみ・変換前）は、ジャンルの色の背景に番組名を
 * 大きく置いた仮の絵にする（番組名がなければ再生のアイコン）
 */
export function ProgramArt({
  mediaId,
  hasThumbnail,
  size = 'card',
  tone = 'none',
  label,
  eager = false,
  children,
}: {
  /** 映像の実体（media）のid。映像がない番組はnull */
  mediaId: number | null;
  /** サムネイルがあるか */
  hasThumbnail: boolean;
  /** 大きさ。カード（既定）、詳細の大きな絵、一覧の行 */
  size?: 'card' | 'hero' | 'row';
  /** サムネイルがないときの背景の色（ジャンル） */
  tone?: GenreTone;
  /** サムネイルがないときに置く番組名 */
  label?: string;
  /** 最初から見えている大きな絵。画面に近づくのを待たずに読む */
  eager?: boolean;
  /** 絵の上に重ねるもの（局名、続きのプログレスバー） */
  children?: ReactNode;
}) {
  return (
    <span
      className={`${styles.art} ${size === 'hero' ? styles.hero : size === 'row' ? styles.row : ''}`}
      data-tone={tone}
    >
      {mediaId !== null && hasThumbnail ? (
        // 一覧の行やカードは画面の外のものが多いので、近づいてから読む
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={thumbnailUrl(mediaId)}
          alt=""
          loading={eager ? 'eager' : 'lazy'}
          decoding="async"
        />
      ) : label !== undefined && label !== '' ? (
        <span className={styles.label} aria-hidden="true">
          {label}
        </span>
      ) : (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M9 7l8 5-8 5z" fill="currentColor" />
        </svg>
      )}
      {children}
    </span>
  );
}
