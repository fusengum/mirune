/**
 * イマーシブの番組表の下のバー（`ImmersiveGuideBand`）。
 *
 * @see docs/design/immersive-mode.md §3.5
 * @module
 */

import {
  IMMERSIVE_GUIDE_BAND_LABEL,
  IMMERSIVE_GUIDE_HINT_POINTER,
  IMMERSIVE_GUIDE_HINT_TOUCH,
} from '../../lib/immersive-guide';
import styles from './ImmersiveGuide.module.css';

/**
 * イマーシブの番組表の下のバー。選んでいる番組の局・時刻・ジャンルと番組名を出す。
 * 中身は`GuideScroller`が枠を移動するときに直接書き換える（Reactの再描画はない）。選ぶ前は案内の文
 */
export function ImmersiveGuideBand() {
  return (
    <div
      className={styles.band}
      data-guide-band=""
      role="status"
      aria-label={IMMERSIVE_GUIDE_BAND_LABEL}
    >
      <span className={styles.bar} data-band-bar="" aria-hidden="true" />
      <span className={styles.text}>
        <span className={styles.meta} data-band-meta="" />
        <span className={styles.title} data-band-title="" />
      </span>
      <span className={`${styles.hint} ${styles.hintPointer}`}>{IMMERSIVE_GUIDE_HINT_POINTER}</span>
      <span className={`${styles.hint} ${styles.hintTouch}`}>{IMMERSIVE_GUIDE_HINT_TOUCH}</span>
    </div>
  );
}
