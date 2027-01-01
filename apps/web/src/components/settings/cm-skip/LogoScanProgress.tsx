/**
 * ロゴの解析・確認の進み具合の表示。
 *
 * @module
 */
import type { ProgressView } from '../../../lib/cm-skip-flow';
import {
  PROGRESS_ARIA,
  SCAN_AWAY_NOTE,
  checkProgressText,
  etaText,
  percentText,
  scanInterruptedText,
  scanWaitingText,
  scenesText,
} from '../../../lib/cm-skip-messages';
import shared from '../Settings.module.css';
import styles from './CmSkip.module.css';

/** 解析・確認の進み具合（読んだ割合のバー、使えた場面の数、残りの時間）を表示する。始まる前は待ちの案内を出す */
export function LogoScanProgress({
  title,
  progress,
}: {
  /** 進み具合の見出し */
  title: string;
  /** 表示する進み具合 */
  progress: ProgressView;
}) {
  const percent = progress.percent;
  return (
    <div className={styles.progress}>
      <div className={styles.progressHead}>
        <span className={styles.stepTitle}>{title}</span>
        {progress.recording === null ? null : (
          <span className={shared.muted}>
            {checkProgressText(progress.recording.index, progress.recording.total)}
          </span>
        )}
        {percent === null ? null : <span className={shared.strong}>{percentText(percent)}</span>}
      </div>
      <div
        className={styles.progressTrack}
        role="progressbar"
        aria-label={PROGRESS_ARIA}
        aria-valuemin={0}
        aria-valuemax={100}
        {...(percent === null ? {} : { 'aria-valuenow': Math.floor(percent) })}
      >
        <div
          className={styles.progressFill}
          data-indeterminate={percent === null}
          style={percent === null ? undefined : { width: `${percent}%` }}
        />
      </div>
      {progress.waiting ? (
        <p className={styles.note} role="status">
          {progress.interrupted
            ? scanInterruptedText(progress.waitingFor)
            : scanWaitingText(progress.waitingFor)}
        </p>
      ) : null}
      {progress.scenes === null && progress.etaSec === null ? null : (
        <div className={styles.progressFacts}>
          {progress.scenes === null ? null : (
            <span>{scenesText(progress.scenes.uniform, progress.scenes.total)}</span>
          )}
          {progress.etaSec === null ? null : <span>{etaText(progress.etaSec)}</span>}
        </div>
      )}
      <p className={shared.cardNote}>{SCAN_AWAY_NOTE}</p>
    </div>
  );
}
