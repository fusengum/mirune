/**
 * 場面の行頭のマーカー（音声・テロップの出どころ）。検索の場面の行で使用する。
 *
 * @module
 */
import type { CaptionLineSource } from '@mirune/shared/db';
import { SCENE_SOURCE_MARKS } from '../lib/search-messages';
import styles from './SceneSourceMark.module.css';

/** 出どころのアイコンのパス（24×24、線のみ）。マイクは設定の目次「音声の文字起こし」と同じ絵 */
const ICON_PATHS: Record<CaptionLineSource, string | null> = {
  caption: null,
  audio: 'M12 3a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM6 11a6 6 0 0 0 12 0M12 17v4M9 21h6',
  telop: 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM8 9h8M12 9v7',
};

/**
 * 場面の行頭のマーカー。音声は「音声から」、テロップは「テロップから」を出し、字幕の行はマーカーなし
 * （マーカーのない行が放送の字幕、ある行が機械が起こした文）。飾りのアイコンは読み上げず、言葉のみ読み上げる。
 * マーカーはフォーカスを受けない（行全体が1つのリンク）
 */
export function SceneSourceMark({
  source,
}: {
  /** 文の出どころ（字幕はマーカーなし） */
  source: CaptionLineSource;
}) {
  const label = SCENE_SOURCE_MARKS[source];
  const path = ICON_PATHS[source];
  if (label === null || path === null) return null;
  return (
    <span className={styles.mark}>
      <svg viewBox="0 0 24 24" className={styles.icon} aria-hidden="true" focusable="false">
        <path d={path} />
      </svg>
      {label}
    </span>
  );
}
