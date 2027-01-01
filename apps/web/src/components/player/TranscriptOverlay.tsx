/**
 * 再生画面の、音声の文字起こしの表示（`TranscriptOverlay`）。
 *
 * @see docs/design/playback.md §11.8
 * @module
 */

import { TRANSCRIPT_NOTICE } from '../../lib/watch-messages';
import styles from './TranscriptOverlay.module.css';

/**
 * 音声の文字起こしを映像の下寄りに、半透明のバーに乗せて出す。
 * 表示を始めたときは、バーの上に誤りがありうる旨の1文を少しの間出す。操作部が出ている間はその上へ
 */
export function TranscriptOverlay({
  text,
  notice,
  aboveControls,
}: {
  /** いまの文字起こし。出す文がなければnull */
  text: string | null;
  /** 誤りがありうる旨の1文を出すか */
  notice: boolean;
  /** 操作部が出ているか。出ているときはその上へ置く */
  aboveControls: boolean;
}) {
  if (text === null && !notice) return null;
  return (
    <div className={`${styles.layer} ${aboveControls ? styles.aboveControls : ''}`}>
      {notice ? (
        <p className={styles.notice} role="status">
          {TRANSCRIPT_NOTICE}
        </p>
      ) : null}
      {text === null ? null : <p className={styles.band}>{text}</p>}
    </div>
  );
}
