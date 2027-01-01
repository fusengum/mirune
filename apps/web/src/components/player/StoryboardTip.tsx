/**
 * シークバーに重ねる、位置のサムネイルと時刻（`StoryboardTip`）。
 *
 * @see docs/design/storyboard.md §7
 * @module
 */

import type { CSSProperties } from 'react';
import styles from '../Player.module.css';
import type { StoryboardView } from './useStoryboard';

/**
 * シークバーに重ねた位置のサムネイルと時刻。バーの真上に出し、バーの両端では画面の外へはみ出さないようにずらす。
 * サムネイルは表示の枠の中に、画像（スプライト）の一部を寄せて出す。CMの区間のマーカーはバーの線と同じ高さにあり、重ならない
 */
export function StoryboardTip({
  ratio,
  view,
  timeText,
}: {
  /** バーの中の位置（0〜1） */
  ratio: number;
  /** 表示する画像の一部（スプライトの位置と大きさ） */
  view: StoryboardView;
  /** 位置の時刻の文字 */
  timeText: string;
}) {
  return (
    <div
      className={styles.storyboardTip}
      style={{ '--storyboard-at': `${(ratio * 100).toFixed(3)}%` } as CSSProperties}
      aria-hidden="true"
    >
      <div
        className={styles.storyboardImage}
        style={{
          aspectRatio: view.aspect,
          backgroundImage: `url(${view.url})`,
          backgroundSize: view.backgroundSize,
          backgroundPosition: view.backgroundPosition,
        }}
      />
      <span className={styles.storyboardTime}>{timeText}</span>
    </div>
  );
}
