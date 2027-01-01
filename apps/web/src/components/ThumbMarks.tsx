/**
 * サムネイルに重ねる状態・映像の種類のマーカーと、その凡例（`Mark`・`ThumbMarks`・`ThumbMarkLegend`）。
 *
 * 録画一覧、検索、詳細などのサムネイルで使う。マーカーの種類と文言は`lib/thumb-marks.ts`で決める。
 *
 * @see docs/design/ui-wording.md
 * @module
 */

import type { ReactNode } from 'react';
import type { ThumbMark, ThumbMarkKind } from '../lib/thumb-marks';
import { THUMB_MARK_LEGEND_TITLE, thumbMarkLegendFor } from '../lib/thumb-marks';
import styles from './ThumbMarks.module.css';

/* アイコンのマーカーの絵。ボタンや上のメニューと同じ絵（録画中は丸、予約は「予約」のメニューの時計、視聴済みは「視聴済みにする」） */
const ICONS: Partial<Record<ThumbMarkKind, ReactNode>> = {
  recording: <circle cx="12" cy="12" r="6" fill="currentColor" stroke="none" />,
  reserved: <path d="M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2" />,
  finished: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M8 12.5l3 3 5-6" />
    </>
  ),
};

const TONE: Partial<Record<ThumbMarkKind, string | undefined>> = {
  recording: styles.recording,
  reserved: styles.reserved,
};

/**
 * 1つの印（マーカー）。見た目はアイコンか短い文字、説明はtitleと読み上げ用の文字。
 * 凡例とサムネイルの両方で使う。
 */
export function Mark({
  mark,
}: {
  /** 表示する印 */
  mark: ThumbMark;
}) {
  const icon = ICONS[mark.kind];
  return (
    <span
      className={[styles.mark, icon === undefined ? null : styles.icon, TONE[mark.kind]]
        .filter(Boolean)
        .join(' ')}
      title={mark.label}
    >
      {icon === undefined ? (
        <span aria-hidden="true">{mark.text}</span>
      ) : (
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          {icon}
        </svg>
      )}
      <span className="visually-hidden">{mark.label}</span>
    </span>
  );
}

/** サムネイルに重ねる印。左上は番組の状態、右下は映像の種類（見ている途中なら見た割合のバーの上） */
export function ThumbMarks({
  state,
  media,
  aboveBar,
}: {
  /** 左上に並べる、番組の状態の印（録画中、予約、視聴済みなど） */
  state: readonly ThumbMark[];
  /** 右下に並べる、映像の種類の印（DR、画質、CMなど） */
  media: readonly ThumbMark[];
  /** 見た割合のバーがあるとき、右下の印をバーの上へずらす */
  aboveBar: boolean;
}) {
  return (
    <>
      {state.length === 0 ? null : (
        <span className={styles.state}>
          {state.map((m) => (
            <Mark key={m.kind} mark={m} />
          ))}
        </span>
      )}
      {media.length === 0 ? null : (
        <span className={`${styles.media} ${aboveBar ? styles.aboveBar : ''}`}>
          {media.map((m) => (
            <Mark key={m.kind} mark={m} />
          ))}
        </span>
      )}
    </>
  );
}

/**
 * 「印の見方」のボタンと凡例（スマホは行を押すと再生へ移り、印ごとの説明を出せないため）。
 * popoverで出すので、外を押すかEscで閉じる。1つの画面に1つだけ置く（popoverのidが固定のため）。
 * スマホの幅ではアイコンのみのボタンにする。
 */
export function ThumbMarkLegend({
  drStore = false,
}: {
  /** DR（放送画質）のまま残す間か（DRの印の行を出さない） */
  drStore?: boolean;
}) {
  const id = 'thumb-mark-legend';
  return (
    <>
      <button
        type="button"
        className={styles.legendButton}
        popoverTarget={id}
        title={THUMB_MARK_LEGEND_TITLE}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <circle cx="12" cy="12" r="9" />
          <path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17h.01" />
        </svg>
        <span className={styles.legendText}>{THUMB_MARK_LEGEND_TITLE}</span>
      </button>
      <div id={id} popover="auto" className={styles.legend} aria-labelledby={`${id}-title`}>
        <h2 id={`${id}-title`} className={styles.legendTitle}>
          {THUMB_MARK_LEGEND_TITLE}
        </h2>
        <dl className={styles.legendList}>
          {thumbMarkLegendFor(drStore).map((entry) => (
            <div key={entry.text} className={styles.legendRow}>
              {/* 印の説明は右の文と同じなので、読み上げは右の文のみ */}
              <dt className={styles.legendMarks} aria-hidden="true">
                {entry.marks.map((m) => (
                  <Mark key={m.text ?? m.kind} mark={m} />
                ))}
              </dt>
              <dd>{entry.text}</dd>
            </div>
          ))}
        </dl>
        <button
          type="button"
          className={styles.legendClose}
          popoverTarget={id}
          popoverTargetAction="hide"
        >
          閉じる
        </button>
      </div>
    </>
  );
}
