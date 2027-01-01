/**
 * イマーシブの番組表の「現在の時刻へ移動」ボタン（`GuideNowButton`）。
 *
 * @see docs/design/immersive-mode.md §3.5
 * @module
 */

'use client';

import { type GuideDay, MINUTES_PER_DAY, initialScrollMinute } from '../../lib/guide-time';
import { IMMERSIVE_GUIDE_NOW_BUTTON } from '../../lib/immersive-guide';
import styles from './ImmersiveGuide.module.css';

/** 「現在の時刻へ移動」。表の位置を、開いたときと同じ「いま」の少し前へ、なめらかに送る */
export function GuideNowButton({
  day,
}: {
  /** 表示している日。「いま」の位置の計算に使う */
  day: GuideDay;
}) {
  return (
    <button
      type="button"
      className={styles.now}
      title={IMMERSIVE_GUIDE_NOW_BUTTON}
      onClick={() => {
        const scroller = document.querySelector<HTMLElement>('[data-guide-scroller]');
        const body = scroller?.querySelector<HTMLElement>('[data-guide-body]');
        if (scroller == null || body == null) return;
        const top = Math.round(
          initialScrollMinute(new Date(), day) * (body.offsetHeight / MINUTES_PER_DAY),
        );
        // 動きを減らす設定では、送らずに移動する
        const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        scroller.scrollTo({ top, behavior: reduce ? 'auto' : 'smooth' });
      }}
    >
      <svg className={styles.nowIcon} viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="2" />
        <path
          d="M12 7v5l3 2"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
      <span className={styles.nowLabel}>{IMMERSIVE_GUIDE_NOW_BUTTON}</span>
    </button>
  );
}
