/**
 * 「処理の状況」のテロップの読み取りの区画。
 *
 * @see docs/design/transcript-search.md §8.6
 * @module
 */
import Link from 'next/link';
import {
  TELOP_PROCESSING_LINK_LABEL,
  TELOP_PROCESSING_UNREADABLE_TEXT,
} from '../../../lib/telop-messages';
import type { TelopLine } from '../../../lib/telop-status-wire';
import { processingLineText } from '../../../lib/transcript-messages';
import local from '../ProcessingStatus.module.css';
import styles from '../Settings.module.css';
import mine from '../transcripts/Transcripts.module.css';

/**
 * 「処理の状況」のテロップの読み取りの区画を表示する。音声の文字起こしと同じ形の1行（待ちと実行中の数）と、
 * テロップの読み取りの画面へのリンクを出す。細かい状態と失敗した番組は、その画面にのみ出す。
 * 追加していなければ区画ごと出さない。
 */
export function TelopProcessingSection({
  line,
}: {
  /** 区画に出す1行の内容 */
  line: TelopLine;
}) {
  if (!line.visible) return null;
  return (
    <div className={local.inline}>
      <p className={styles.muted}>
        {line.readable
          ? processingLineText(line.waiting, line.running)
          : TELOP_PROCESSING_UNREADABLE_TEXT}
      </p>
      <Link href="/settings/telops" className={mine.link}>
        {TELOP_PROCESSING_LINK_LABEL}
      </Link>
    </div>
  );
}
