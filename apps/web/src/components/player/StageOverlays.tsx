/**
 * 再生画面の映像の上に重ねる表示（キー操作の表示、待ちの表示、再生前後の案内、キャプチャのあとの知らせ、次の回の予告）。
 *
 * @see docs/design/series-playthrough.md §6
 * @see docs/design/capture.md §7.1
 * @see docs/design/immersive-mode.md §19
 * @module
 */

import Link from 'next/link';
import { type ReactNode, useEffect, useRef } from 'react';
import { CAPTURES_HREF, CAPTURE_LINK_LABEL } from '../../lib/capture-player';
import { formatStart } from '../../lib/format';
import type { State } from '../../lib/player-types';
import { NEXT_EPISODE_COUNTDOWN_SEC } from '../../lib/series-next';
import {
  CANCEL_NEXT_LABEL,
  ENDED_NOTICE,
  NEXT_EPISODE_LABEL,
  PLAY_NEXT_LABEL,
  PLAY_NOW_LABEL,
  REPLAY_LABEL,
  RESTART_LABEL,
  sceneLabel,
  UNATTENDED_STOPPED_NOTICE,
  nextEpisodeAnnouncement,
  nextEpisodeCountdown,
  resumeLabel,
} from '../../lib/watch-messages';
import styles from '../Player.module.css';
import { SkipBackIcon, SkipForwardIcon, SpinnerIcon } from '../PlayerIcons';
import { Thumbnail } from '../Thumbnail';
import type { NextEpisodeView } from './useNextEpisode';

/** 映像の上に重ねる短い表示。ダブルタップ・キーボード操作の表示（押した側に出す。keyは出し直しのため、呼び出し側が付ける） */
export function FlashMark({
  side,
  text,
}: {
  /** 出す位置。左右は、送る・戻すの矢印のアイコンも付ける */
  side: 'left' | 'right' | 'center';
  /** 表示する文字（「+10秒」など） */
  text: string;
}) {
  return (
    <div
      className={`${styles.tapSeek} ${
        side === 'left'
          ? styles.tapSeekLeft
          : side === 'right'
            ? styles.tapSeekRight
            : styles.tapSeekCenter
      }`}
      aria-hidden="true"
    >
      {side === 'left' ? <SkipBackIcon /> : null}
      <span>{text}</span>
      {side === 'right' ? <SkipForwardIcon /> : null}
    </div>
  );
}

/** 映像の中央の短い表示。待ちを示すときは回るアイコンを付ける */
export function StatusChip({
  spinner,
  children,
}: {
  /** 待ちを示す回るアイコンを付けるか */
  spinner: boolean;
  /** 表示する文 */
  children: ReactNode;
}) {
  return (
    <div className={styles.chip} role="status">
      {spinner ? (
        <span className={styles.spinner}>
          <SpinnerIcon />
        </span>
      ) : null}
      {children}
    </div>
  );
}

/** 再生していないときの表示：エラー・最後まで再生した・案内と、「再生する」などのボタン */
export function StartOverlay({
  state,
  resumeOffer,
  scene = false,
  next,
  onStart,
  onStartOver,
}: {
  /** プレーヤーの状態 */
  state: State;
  /** 続きから始める位置（タイムラインの秒）。なければnull */
  resumeOffer: number | null;
  /** resumeOfferが場面から開いた位置（`?t=`）。主のボタンを「12:05から再生」にする */
  scene?: boolean;
  /** 見終わったあとの次の回（連続再生）。なければnull */
  next: NextEpisodeView | null;
  /** 再生を始める（続きの位置があればそこから） */
  onStart: () => void;
  /** 最初から再生する */
  onStartOver: () => void;
}) {
  if (state.kind === 'ended' && next !== null) {
    return <NextEpisodeOverlay next={next} onReplay={onStart} />;
  }
  return (
    <div className={styles.overlay}>
      {state.kind === 'error' ? (
        <p className={styles.error} role="alert">
          {state.message}
        </p>
      ) : state.kind === 'ended' ? (
        <p className={styles.notice} role="status">
          {ENDED_NOTICE}
        </p>
      ) : state.kind === 'idle' && state.notice !== undefined ? (
        <p className={styles.notice}>{state.notice}</p>
      ) : null}
      {state.kind === 'idle' && resumeOffer !== null ? (
        <div className={styles.startRow}>
          <button type="button" className={styles.start} onClick={onStart}>
            {scene ? sceneLabel(resumeOffer) : resumeLabel(resumeOffer)}
          </button>
          <button type="button" className={styles.startSecondary} onClick={onStartOver}>
            {RESTART_LABEL}
          </button>
        </div>
      ) : (
        <button
          type="button"
          className={styles.start}
          disabled={state.kind === 'starting'}
          onClick={onStart}
        >
          {state.kind === 'starting'
            ? '準備中…'
            : state.kind === 'error'
              ? 'もう一度再生する'
              : state.kind === 'ended'
                ? REPLAY_LABEL
                : '再生する'}
        </button>
      )}
    </div>
  );
}

/** 見終わったときの次の回の予告（`docs/design/series-playthrough.md` §6） */
function NextEpisodeOverlay({ next, onReplay }: { next: NextEpisodeView; onReplay: () => void }) {
  const { info, phase } = next;
  const counting = phase === 'counting';
  const playRef = useRef<HTMLButtonElement>(null);
  // 決定キー・Spaceで押せるよう、出たときと「取り消す」のあとのフォーカスは主のボタンへ
  useEffect(() => {
    playRef.current?.focus({ preventScroll: true });
  }, [phase]);
  return (
    // 予告の外（映像の面）を押すと取り消す
    <div
      className={`${styles.overlay} ${styles.nextOverlay}`}
      onClick={(event) => {
        if (counting && event.target === event.currentTarget) next.cancel();
      }}
    >
      <p className={`${styles.notice} ${phase === 'stopped' ? '' : styles.endedNote}`}>
        {phase === 'stopped' ? UNATTENDED_STOPPED_NOTICE : ENDED_NOTICE}
      </p>
      {/* 出たときに1回だけ読む（秒数の変化は読まない）。見える側は読み上げから外す */}
      <div role="status">
        <span className="visually-hidden">
          {counting
            ? nextEpisodeAnnouncement(info.title, NEXT_EPISODE_COUNTDOWN_SEC)
            : `${NEXT_EPISODE_LABEL}、${info.title}`}
        </span>
        <div className={styles.nextCard} aria-hidden="true">
          <Thumbnail mediaId={info.mediaId} hasThumbnail={info.hasThumbnail} size="small" />
          <span className={styles.nextText}>
            <span className={styles.nextLabel}>{NEXT_EPISODE_LABEL}</span>
            <span className={styles.nextTitle}>{info.title}</span>
            <span className={styles.nextDate}>{formatStart(info.startAt)}</span>
          </span>
        </div>
      </div>
      {info.skippedText === null ? null : <p className={styles.nextNote}>{info.skippedText}</p>}
      {counting ? (
        <p className={styles.nextCount} aria-hidden="true">
          {nextEpisodeCountdown(next.secondsLeft)}
        </p>
      ) : null}
      <div className={styles.startRow}>
        <button type="button" ref={playRef} className={styles.start} onClick={next.play}>
          {counting ? PLAY_NOW_LABEL : PLAY_NEXT_LABEL}
        </button>
        <button
          type="button"
          className={styles.startSecondary}
          onClick={counting ? next.cancel : onReplay}
        >
          {counting ? CANCEL_NEXT_LABEL : REPLAY_LABEL}
        </button>
      </div>
    </div>
  );
}

/**
 * キャプチャのあとの知らせ。横の中央、操作部が出ている間はそのすぐ上。
 * 撮れたときは「キャプチャを表示」のリンクを添える。ポインタ・フォーカスが載っている間は消さない
 */
export function CaptureNoticeChip({
  notice,
  aboveControls,
  onHold,
}: {
  /** 知らせの種類（撮れた・失敗）と文 */
  notice: { kind: 'done' | 'failed'; text: string };
  /** 操作部が出ているか。出ているときはそのすぐ上に置く */
  aboveControls: boolean;
  /** ポインタ・フォーカスが載っている間はtrue。載っている間は消さない */
  onHold: (hold: boolean) => void;
}) {
  return (
    <div
      className={`${styles.captureNotice} ${aboveControls ? styles.cornerAboveControls : ''}`}
      role="status"
      onPointerEnter={() => {
        onHold(true);
      }}
      onPointerLeave={() => {
        onHold(false);
      }}
      onFocus={() => {
        onHold(true);
      }}
      onBlur={() => {
        onHold(false);
      }}
    >
      {notice.text}
      {notice.kind === 'done' ? (
        <Link href={CAPTURES_HREF} className={styles.captureLink}>
          {CAPTURE_LINK_LABEL}
        </Link>
      ) : null}
    </div>
  );
}

/**
 * イマーシブの再生画面の次の回の予告。終わりの30秒前から右下に出し、秒読みは
 * 最後まで再生してから（文言は見終わったときの予告と同じ）。見終わるまでは「次の回を再生」のみ、見終わって数えている間は
 * 「今すぐ再生」と「取り消す」。見終わってから出たとき（と、取り消したあと）は主のボタンへフォーカスを置く
 */
export function NextEpisodeCard({
  next,
}: {
  /** 次の回の予告の状態と操作 */
  next: NextEpisodeView;
}) {
  const { info, phase, ended } = next;
  const counting = ended && phase === 'counting';
  const playRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (ended) playRef.current?.focus({ preventScroll: true });
  }, [ended, phase]);
  return (
    <section className={styles.nextCardImm} aria-label={NEXT_EPISODE_LABEL}>
      {/* 出たときに1回だけ読む（秒数の変化は読まない）。見える側は読み上げから外す */}
      <div role="status">
        <span className="visually-hidden">
          {counting
            ? nextEpisodeAnnouncement(info.title, NEXT_EPISODE_COUNTDOWN_SEC)
            : `${NEXT_EPISODE_LABEL}、${info.title}`}
        </span>
        <div className={styles.nextCardImmHead} aria-hidden="true">
          <Thumbnail mediaId={info.mediaId} hasThumbnail={info.hasThumbnail} size="small" />
          <span className={styles.nextText}>
            <span className={styles.nextLabelImm}>{NEXT_EPISODE_LABEL}</span>
            <span className={styles.nextTitle}>{info.title}</span>
            <span className={styles.nextDate}>{formatStart(info.startAt)}</span>
          </span>
        </div>
      </div>
      {ended && phase === 'stopped' ? (
        <p className={styles.nextNote}>{UNATTENDED_STOPPED_NOTICE}</p>
      ) : null}
      {info.skippedText === null ? null : <p className={styles.nextNote}>{info.skippedText}</p>}
      {counting ? (
        <p className={styles.nextCount} aria-hidden="true">
          {nextEpisodeCountdown(next.secondsLeft)}
        </p>
      ) : null}
      <div className={styles.nextCardImmButtons}>
        <button type="button" ref={playRef} className={styles.nextPlayImm} onClick={next.play}>
          {counting ? PLAY_NOW_LABEL : PLAY_NEXT_LABEL}
        </button>
        {counting ? (
          <button type="button" className={styles.nextCancelImm} onClick={next.cancel}>
            {CANCEL_NEXT_LABEL}
          </button>
        ) : null}
      </div>
    </section>
  );
}
