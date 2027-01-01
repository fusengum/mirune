/**
 * 「処理の状況」の字幕の取り出しの区画。
 *
 * @see docs/design/caption-search.md §10
 * @module
 */
import type { CaptionStatus } from '../../lib/caption-status';
import {
  CAPTION_QUEUE_UNREADABLE_TEXT,
  captionStatusText,
} from '../../lib/caption-search-messages';
import styles from './Settings.module.css';

/** 字幕の取り出しの待ちと実行中の数を1行で出す。設定の「処理の状況」で使用する */
export function CaptionExtractSection({
  status,
}: {
  /** 字幕の取り出しの状況 */
  status: CaptionStatus;
}) {
  return (
    <p className={styles.muted}>
      {status.readable ? captionStatusText(status) : CAPTION_QUEUE_UNREADABLE_TEXT}
    </p>
  );
}
