/**
 * 数秒おきに取り直す画面の「更新できていない」注意。
 *
 * @module
 */

import { LIVE_STALE_TEXT } from '../../lib/live-messages';
import styles from './Settings.module.css';

/** 数秒おきに取り直す画面で、続けて取れなかったときに出す注意を表示する。数字が止まっているのを、最新と見間違えないため */
export function LiveStaleNote() {
  return (
    <p className={styles.notice} data-tone="warn" role="status">
      {LIVE_STALE_TEXT}
    </p>
  );
}
