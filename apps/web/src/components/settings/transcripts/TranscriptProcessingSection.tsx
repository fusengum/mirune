/**
 * 「処理の状況」の音声の文字起こしの区画。
 *
 * @see docs/design/transcript-search.md §7.12
 * @module
 */
import Link from 'next/link';
import {
  PROCESSING_LINK_LABEL,
  PROCESSING_UNREADABLE_TEXT,
  processingLineText,
} from '../../../lib/transcript-messages';
import type { TranscriptLine } from '../../../lib/transcript-status-wire';
import local from '../ProcessingStatus.module.css';
import styles from '../Settings.module.css';
import mine from './Transcripts.module.css';

/**
 * 「処理の状況」の音声の文字起こしの区画を表示する。字幕の取り出しと同じ形の1行（待ちと実行中の数）と、
 * 音声の文字起こしの画面へのリンクを出す。細かい状態と失敗した番組は、その画面にのみ出す。
 * 追加していなければ区画ごと出さない。
 */
export function TranscriptProcessingSection({
  line,
}: {
  /** 区画に出す1行の内容 */
  line: TranscriptLine;
}) {
  if (!line.visible) return null;
  return (
    <div className={local.inline}>
      <p className={styles.muted}>
        {line.readable
          ? processingLineText(line.waiting, line.running)
          : PROCESSING_UNREADABLE_TEXT}
      </p>
      <Link href="/settings/transcripts" className={mine.link}>
        {PROCESSING_LINK_LABEL}
      </Link>
    </div>
  );
}
