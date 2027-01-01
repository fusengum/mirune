/**
 * イマーシブの再生画面で、映像の上に重ねる上の段（`ImmersiveTopBar`）と、スマホの中央の操作（`ImmersiveCenterControls`）。
 *
 * @see docs/design/immersive-mode.md §19
 * @module
 */

'use client';

import Link from 'next/link';
import { MoreIcon, PauseIcon, PlayIcon } from '../PlayerIcons';
import { panelTabIcon, useImmersiveWatch } from '../immersive/ImmersiveWatch';
import { WATCH_TAB_LABELS } from '../../lib/immersive-player';
import styles from '../Player.module.css';
import { ToolButtons, type ToolButtonsProps } from './ToolButtons';

/**
 * イマーシブの再生画面で、映像の上に重ねる上の段。
 * 戻る・番組名・局と日時、PCは右に面のボタン（場面を検索する・同じシリーズ・番組情報）、スマホは右にキャプチャ・字幕・
 * データ放送・「その他」。下の列と同じく、一定時間操作がなければ隠れる
 */
export function ImmersiveTopBar({
  visible,
  playing,
  tools,
  onMore,
  onInteract,
}: {
  /** 表示しているか。隠れている間はフォーカスを受けない */
  visible: boolean;
  /** 再生中か。ツールのボタンと「その他」は、再生が始まってから出す（それまでは映像がなく、枠も開かない） */
  playing: boolean;
  /** 右に並べるツールのボタン（キャプチャ、字幕、データ放送）の設定 */
  tools: Omit<ToolButtonsProps, 'visible'>;
  /** 「その他」のシートを開く（スマホ。PCは下の列のボタンから開く） */
  onMore: () => void;
  /** 操作があったとき。隠れるまでの時間を数え直す */
  onInteract: () => void;
}) {
  const watch = useImmersiveWatch();
  if (watch === null) return null;
  const tabIndex = visible ? 0 : -1;
  return (
    <div
      className={`${styles.immTop} ${visible ? '' : styles.immTopHidden}`}
      aria-hidden={!visible}
      onPointerDown={onInteract}
      onKeyDown={onInteract}
    >
      <Link
        href={watch.back.href}
        onClick={watch.back.onClick}
        className={`${styles.iconButton} ${styles.immBack}`}
        aria-label={`戻る（${watch.back.label}）`}
        title="戻る"
        tabIndex={tabIndex}
      >
        <svg
          width="22"
          height="22"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M15 5l-7 7 7 7" />
        </svg>
      </Link>
      <div className={styles.immHeading}>
        <p className={styles.immTitle}>{watch.title}</p>
        <p className={styles.immWhen}>{watch.when}</p>
      </div>
      <div className={styles.immPanelButtons}>
        {watch.tabs.map((tab) => {
          const pressed = watch.panel.open && watch.panel.tab === tab;
          return (
            <button
              key={tab}
              type="button"
              className={styles.immPanelButton}
              aria-pressed={pressed}
              onClick={() => {
                watch.togglePanel(tab);
              }}
              tabIndex={tabIndex}
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d={panelTabIcon(tab)} />
              </svg>
              {WATCH_TAB_LABELS[tab]}
            </button>
          );
        })}
      </div>
      {playing ? (
        <div className={styles.immTools}>
          <ToolButtons {...tools} visible={visible} />
          <button
            type="button"
            className={`${styles.iconButton} ${styles.toolButton}`}
            onClick={onMore}
            aria-label="その他"
            aria-haspopup="dialog"
            title="その他"
            tabIndex={tabIndex}
          >
            <MoreIcon />
          </button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * スマホで映像の中央に常に置く、30秒戻る・再生（一時停止）・30秒進むの大きなボタン。PCでは出さない（CSS）。
 * 操作部と同じく、一定時間操作がなければ隠れる
 */
export function ImmersiveCenterControls({
  visible,
  paused,
  onTogglePlay,
  onSeekBy,
  onInteract,
}: {
  /** 表示しているか。隠れている間はフォーカスを受けない */
  visible: boolean;
  /** 一時停止中か。再生と一時停止のボタンの表示を切り替える */
  paused: boolean;
  /** 再生と一時停止を切り替える */
  onTogglePlay: () => void;
  /** 再生位置を相対的に移す（秒。負は戻る） */
  onSeekBy: (deltaSec: number) => void;
  /** 操作があったとき。隠れるまでの時間を数え直す */
  onInteract: () => void;
}) {
  const tabIndex = visible ? 0 : -1;
  return (
    <div
      className={`${styles.immCenter} ${visible ? '' : styles.immCenterHidden}`}
      aria-hidden={!visible}
      onPointerDown={onInteract}
    >
      <button
        type="button"
        className={styles.immCenterSide}
        onClick={() => {
          onSeekBy(-30);
        }}
        aria-label="30秒戻る"
        tabIndex={tabIndex}
      >
        <svg
          width="34"
          height="34"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 5a8 8 0 1 1-7.4 5M12 5L9 2.5M12 5L9 7.5" />
        </svg>
        <span aria-hidden="true">30</span>
      </button>
      <button
        type="button"
        className={styles.immCenterMain}
        onClick={onTogglePlay}
        aria-label={paused ? '再生' : '一時停止'}
        tabIndex={tabIndex}
      >
        {paused ? <PlayIcon /> : <PauseIcon />}
      </button>
      <button
        type="button"
        className={styles.immCenterSide}
        onClick={() => {
          onSeekBy(30);
        }}
        aria-label="30秒進む"
        tabIndex={tabIndex}
      >
        <svg
          width="34"
          height="34"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 5a8 8 0 1 0 7.4 5M12 5l3-2.5M12 5l3 2.5" />
        </svg>
        <span aria-hidden="true">30</span>
      </button>
    </div>
  );
}
