/**
 * 再生画面の操作部（シークバー・再生・速度・音量・全画面と、各種のメニューのボタン）。
 * Playerが映像に重ねて表示する。
 *
 * @see docs/design/cm-detection.md §4.21
 * @see docs/design/capture.md §7.1
 * @see docs/design/storyboard.md §7
 * @see docs/design/immersive-mode.md §19
 * @module
 */
'use client';

import { type PointerEvent, useRef, useState } from 'react';
import { type CmRange, cmBarLayout } from '../lib/player-cm';
import { type BarGap, barMaskStyle, gapIndexAt } from '../lib/player-timeline-bar';
import {
  type TimeRange,
  formatPlayTime,
  fraction,
  secondsAt,
  speedLabel,
  touchScrubStarted,
} from '../lib/player-seek';
import {
  CHAPTER_NEXT_LABEL,
  CHAPTER_NEXT_NONE,
  CHAPTER_PREV_LABEL,
  CM_AUTO_SKIP_LABEL,
} from '../lib/watch-messages';
import { type MenuItem, PlayerMenu } from './PlayerMenu';
import styles from './Player.module.css';
import { CmMarks } from './player/CmMarks';
import { StoryboardTip } from './player/StoryboardTip';
import type { Storyboard } from './player/useStoryboard';
import { ToolButtons } from './player/ToolButtons';
import {
  Back30Icon,
  CheckBoxIcon,
  EnterFullscreenIcon,
  ExitFullscreenIcon,
  Forward30Icon,
  MoreIcon,
  MutedIcon,
  NextChapterIcon,
  PauseIcon,
  PlayIcon,
  PrevChapterIcon,
  VolumeIcon,
} from './PlayerIcons';

/** 操作部のprops。位置と範囲（全長、いまの位置、見られる範囲、CMの区間など）は、すべて「タイムラインの秒」（`lib/player-line.ts`） */
export interface ControlsProps {
  /** タイムラインの全長（秒） */
  totalSec: number;
  /** いまの再生位置（タイムラインの秒） */
  positionSec: number;
  /** 見られる範囲の先（できあがった分） */
  availableSec: number;
  /** 読み込み済みの範囲 */
  buffered: TimeRange[];
  /** まだできていない位置へ移動しようとして、待っている位置 */
  pendingSec: number | null;
  /** 一時停止中か */
  paused: boolean;
  /** 消音中か */
  muted: boolean;
  /** 音量（0〜1） */
  volume: number;
  /** 再生の速さ（倍率） */
  speed: number;
  /** 全画面か */
  fullscreen: boolean;
  /** セッションの映像の0秒の位置（タイムラインの秒）。この手前は見られる範囲に含めない */
  originSec: number;
  /** 解像度の選択。選択肢が1つなら出さない */
  resolution: {
    label: string;
    items: { value: string; label: string }[];
    selected: string;
    onSelect: (value: string) => void;
    footer: { label: string; disabled?: boolean; onClick: () => void };
  } | null;
  /** 放送画質／変換済みの表示。両方あれば切り替えられる */
  source: {
    label: string;
    items: MenuItem[];
    selected: string;
    onSelect: (value: string) => void;
    switchable: boolean;
  };
  /** 音声の選択（主音声・副音声）。選べなければnull */
  audio: {
    label: string;
    /** 狭い画面で出す短い名前 */
    shortLabel: string;
    items: { value: string; label: string }[];
    selected: string;
    onSelect: (value: string) => void;
  } | null;
  /** この場面のキャプチャ（docs/design/capture.md §7.1）。busyの間は押せない */
  capture: { busy: boolean; onCapture: () => void };
  /** 字幕の表示の切り替え。この番組に字幕がなければnull */
  captions: { enabled: boolean; onToggle: () => void } | null;
  /** データ放送（d）。この番組にデータ放送がなければnull */
  dataBroadcast: { open: boolean; onToggle: () => void } | null;
  /** 再生している映像のCMの区間（タイムラインの秒）。区間がなければ空 */
  cmSegments: readonly CmRange[];
  /** 録画がない区間（タイムラインの秒。録画が分かれた番組）。バーでは空白にして点線を引く。なければ空 */
  gaps: readonly BarGap[];
  /**
   * シークバーのストーリーボード（docs/design/storyboard.md §7）。PCはマウスを載せている間、スマホはバーを
   * つかんで動かしている間、重ねた位置の絵と時刻を出す。絵がない番組（作成中・作れなかった）はnull
   */
  storyboard: Storyboard | null;
  /** 録画がない区間の消去と録画の境目の切れ目のマスク（lib/player-timeline-bar.ts）。なければnull */
  barMask: string | null;
  /**
   * 「CMを自動でとばす」（チェック付きのボタン）。区間のない番組ではnull。
   * 操作部の幅が足りないときは列に置かず、「その他」の中で切り替える（Player.module.cssの @container）
   */
  autoSkipCm: { enabled: boolean; onToggle: () => void } | null;
  /**
   * チャプター送り（再生の右に前、次）。区間のある番組では、30秒戻る・進むの代わりに出す。区間のない番組では
   * null（30秒戻る・進むを出す）。hasNextがfalse（最後のチャプター）のときは、次のボタンを押せなくする
   */
  chapters: { onPrevious: () => void; onNext: () => void; hasNext: boolean } | null;
  /** iPhoneでは音量を変えられないので隠す */
  showVolume: boolean;
  /** 狭い画面（720px以下）の「その他」。開いているか、と開く操作。並べきれない選択はこの中に入る */
  more: { open: boolean; onOpen: () => void };
  /**
   * イマーシブの再生画面（docs/design/immersive-mode.md §19）。再生する映像・解像度・音声・CMの自動スキップは列に置かず、
   * 1つのボタン（moreText。例「DR・1080p」）から「その他」の枠を開く。列の左に時間の文字を出す。通常の表示ではnull
   */
  immersive: { moreText: string } | null;
  /** 操作部を表示しているか（隠しているときは触れない） */
  visible: boolean;
  /** 再生・一時停止を切り替える */
  onTogglePlay: () => void;
  /** 位置（タイムラインの秒）へ移る */
  onSeekTo: (sec: number) => void;
  /** 現在の位置から相対（秒。負は戻る）で移る */
  onSeekBy: (deltaSec: number) => void;
  /** 再生の速さを次の段階へ切り替える */
  onCycleSpeed: () => void;
  /** 消音を切り替える */
  onToggleMute: () => void;
  /** 音量（0〜1）を変える */
  onVolume: (value: number) => void;
  /** 全画面を切り替える */
  onToggleFullscreen: () => void;
  /** バーをつまんでいる間は操作部を隠さない */
  onScrubbing: (scrubbing: boolean) => void;
  /** 操作部に触れた（隠す時計を戻す） */
  onInteract: () => void;
}

const percent = (value: number): string => `${(value * 100).toFixed(3)}%`;

/**
 * 映像に重ねる操作部。上の段がシークバー（いまの位置｜バー｜全長）、下の段がボタン。
 * バーには、見られる範囲（できあがった分）、読み込み済みの範囲、再生した範囲を重ねて描く。
 *
 * 矢印キーなどのキーボード操作はPlayerが受ける（lib/player-keys.ts）。シークバーの上の ← → も同じ5秒。
 *
 * ボタンの段は1段のまま。PCの幅（721px以上）は、再生・30秒戻る・進む｜DR／変換済み・解像度・音声・
 * 字幕・d・速度・消音と音量・全画面。狭い画面（720px以下）は、再生・30秒戻る・進む｜字幕・d・その他・全画面
 * に絞り、DR／変換済み・解像度・音声・速度は「その他」（下から出る枠、PlayerSheet）に入れる。
 * どちらを出すかはCSS（Player.module.cssの @media）で切り替える。
 *
 * CMの区間のある番組では、バーに区間を塗り（CmMarks）、30秒戻る・進むの代わりに「前のチャプター」
 * 「次のチャプター」を置き、その右に「CMを自動でとばす」を置く（ボタンの数は区間のない番組と同じ）。操作部の幅が
 * 足りなければ（@container）、「CMを自動でとばす」は列から外し、「その他」を出してその中で切り替える
 * （docs/design/cm-detection.md §4.21）。
 */
export function PlayerControls(props: ControlsProps) {
  const { totalSec, pendingSec, paused, visible } = props;
  const [scrub, setScrub] = useState<number | null>(null);
  const draggingRef = useRef(false);
  /** 指で押した横の位置（まだつまんでいない間のみ。つまんだら、または離したらnull） */
  const touchStartXRef = useRef<number | null>(null);
  const scrubSecRef = useRef(0);
  /** マウスを載せている位置（録画がない区間の吹き出し用） */
  const [hoverSec, setHoverSec] = useState<number | null>(null);
  // rangeの値の変化を使うのはキーボードの操作のときのみ（指やマウスのあとに遅れて来る変化を拾わない）
  const keyedRef = useRef(false);

  // つまみ：つまんでいる間はその位置、待っている間は待っている位置、ふだんはいまの位置
  const shownSec = scrub ?? pendingSec ?? props.positionSec;
  const shownRatio = fraction(shownSec, totalSec);
  // 再生した範囲：待っている間はいまの位置のまま（見られる範囲が近づく様子が分かる）
  const playedRatio = fraction(scrub ?? props.positionSec, totalSec);
  const timeText = `${formatPlayTime(shownSec, totalSec)} / ${formatPlayTime(totalSec, totalSec)}`;
  // 録画がない区間の上（つまんでいる間、またはマウスを載せている間）は、時刻の代わりに区間の文を出す
  const tipSec = scrub ?? hoverSec;
  const tipGap = tipSec === null ? undefined : props.gaps[gapIndexAt(props.gaps, tipSec)];
  const shownGap = props.gaps[gapIndexAt(props.gaps, shownSec)];
  // 録画がない区間の上は吹き出しの文を出すので、絵は出さない
  const tipView =
    tipSec === null || tipGap !== undefined ? null : (props.storyboard?.viewAt(tipSec) ?? null);

  // CMの区間のバーと、区間の両端でバーを切るマスク
  const cm = cmBarLayout(props.cmSegments, totalSec, {
    fromSec: props.originSec,
    toSec: scrub ?? props.positionSec,
  });

  const commit = (value: number) => {
    props.onSeekTo(value);
  };

  // 指やマウスの位置は自分で秒にする。rangeの値は、つまみの幅（透明な44px）の半分だけ両端を内側に寄せて
  // 割り当てられるので、見えているバーと押した位置がずれる（両端に近いほど大きく、最大でつまみの幅の半分）
  const pointerSec = (event: PointerEvent<HTMLInputElement>): number => {
    const rect = event.currentTarget.getBoundingClientRect();
    return secondsAt(rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0, totalSec);
  };

  const scrubTo = (sec: number) => {
    scrubSecRef.current = sec;
    setScrub(sec);
    props.storyboard?.prepare(sec);
  };

  const startScrub = (event: PointerEvent<HTMLInputElement>) => {
    touchStartXRef.current = null;
    draggingRef.current = true;
    props.onScrubbing(true);
    scrubTo(pointerSec(event));
  };

  const onRangePointerDown = (event: PointerEvent<HTMLInputElement>) => {
    keyedRef.current = false;
    event.currentTarget.setPointerCapture(event.pointerId);
    // 指は、横に動かすまでつままない（離しただけのタップでは移動しない。touchScrubStarted）
    if (event.pointerType === 'touch') {
      touchStartXRef.current = event.clientX;
      return;
    }
    startScrub(event);
  };

  const onRangePointerMove = (event: PointerEvent<HTMLInputElement>) => {
    if (event.pointerType === 'mouse') {
      const sec = pointerSec(event);
      setHoverSec(sec);
      props.storyboard?.prepare(sec);
    }
    const startX = touchStartXRef.current;
    if (startX !== null && touchScrubStarted(startX, event.clientX)) startScrub(event);
    if (draggingRef.current) scrubTo(pointerSec(event));
  };

  const endScrub = (sec: number) => {
    touchStartXRef.current = null;
    if (!draggingRef.current) return;
    draggingRef.current = false;
    props.onScrubbing(false);
    commit(sec);
    setScrub(null);
  };

  const onRangePointerUp = (event: PointerEvent<HTMLInputElement>) => {
    endScrub(pointerSec(event));
  };
  // 取り消し（スクロールに取られたなど）は位置が来ないことがあるので、最後につまんだ位置で決める
  const onRangePointerCancel = () => {
    endScrub(scrubSecRef.current);
  };

  return (
    <div
      className={`${styles.controls} ${visible ? '' : styles.controlsHidden}`}
      aria-hidden={!visible}
      onPointerDown={props.onInteract}
      onKeyDown={props.onInteract}
    >
      <div className={styles.barRow}>
        <span className={styles.time}>{formatPlayTime(shownSec, totalSec)}</span>
        <div className={styles.track}>
          <div className={styles.bars} style={barMaskStyle([cm.mask, props.barMask])}>
            <div className={styles.trackBase} />
            <div
              className={styles.ready}
              style={{
                left: percent(fraction(props.originSec, totalSec)),
                width: percent(
                  Math.max(
                    0,
                    fraction(props.availableSec, totalSec) - fraction(props.originSec, totalSec),
                  ),
                ),
              }}
            />
            {props.buffered.map((range) => (
              <div
                key={`${range.start}-${range.end}`}
                className={styles.loaded}
                style={{
                  left: percent(fraction(range.start, totalSec)),
                  width: percent(fraction(range.end, totalSec) - fraction(range.start, totalSec)),
                }}
              />
            ))}
            <div
              className={styles.played}
              style={{
                left: percent(fraction(props.originSec, totalSec)),
                width: percent(Math.max(0, playedRatio - fraction(props.originSec, totalSec))),
              }}
            />
            <CmMarks bands={cm.bands} />
          </div>
          {props.gaps.map((gap) => (
            <div
              key={gap.startSec}
              className={styles.gapDots}
              style={{ left: percent(gap.left / 100), width: percent(gap.width / 100) }}
            />
          ))}
          {tipGap === undefined || tipSec === null ? null : (
            <div
              className={styles.gapTip}
              style={{ left: percent(fraction(tipSec, totalSec)) }}
              aria-hidden="true"
            >
              {tipGap.label}
            </div>
          )}
          {tipView === null || tipSec === null ? null : (
            <StoryboardTip
              ratio={fraction(tipSec, totalSec)}
              view={tipView}
              timeText={formatPlayTime(tipSec, totalSec)}
            />
          )}
          <div
            className={`${styles.thumb} ${pendingSec === null ? '' : styles.thumbPending}`}
            style={{ left: percent(shownRatio) }}
          />
          <input
            type="range"
            className={styles.range}
            min={0}
            max={Math.max(1, Math.floor(totalSec))}
            step={1}
            value={Math.floor(shownSec)}
            aria-label="再生位置"
            aria-valuetext={shownGap === undefined ? timeText : shownGap.label}
            tabIndex={visible ? 0 : -1}
            onPointerDown={onRangePointerDown}
            onPointerMove={onRangePointerMove}
            onPointerUp={onRangePointerUp}
            onPointerCancel={onRangePointerCancel}
            onPointerLeave={() => {
              setHoverSec(null);
            }}
            onKeyDown={() => {
              keyedRef.current = true;
            }}
            onChange={(event) => {
              // 指やマウスの位置は上のpointerSecで出す。値の変化はキーボードの操作のみ受ける
              if (draggingRef.current || !keyedRef.current) return;
              commit(Number(event.currentTarget.value));
            }}
          />
        </div>
        <span className={styles.time}>{formatPlayTime(totalSec, totalSec)}</span>
      </div>

      <div className={`${styles.buttonRow} ${props.audio === null ? '' : styles.rowWithAudio}`}>
        <button
          type="button"
          className={`${styles.iconButton} ${styles.playButton}`}
          onClick={props.onTogglePlay}
          aria-label={paused ? '再生' : '一時停止'}
          title={paused ? '再生（スペース、K）' : '一時停止（スペース、K）'}
          tabIndex={visible ? 0 : -1}
        >
          {paused ? <PlayIcon /> : <PauseIcon />}
        </button>
        {props.chapters === null ? (
          <>
            <button
              type="button"
              // スマホの幅ではキャプチャのボタンに場所を譲り、「その他」の枠に入れる（docs/design/capture.md §7.1）
              className={`${styles.iconButton} ${styles.wideOnly} ${styles.seekJump}`}
              onClick={() => {
                props.onSeekBy(-30);
              }}
              aria-label="30秒戻る"
              title="30秒戻る"
              tabIndex={visible ? 0 : -1}
            >
              <Back30Icon />
            </button>
            <button
              type="button"
              className={`${styles.iconButton} ${styles.seekJump}`}
              onClick={() => {
                props.onSeekBy(30);
              }}
              aria-label="30秒進む"
              title="30秒進む"
              tabIndex={visible ? 0 : -1}
            >
              <Forward30Icon />
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className={`${styles.iconButton} ${styles.wideOnly}`}
              onClick={props.chapters.onPrevious}
              aria-label={CHAPTER_PREV_LABEL}
              title={CHAPTER_PREV_LABEL}
              tabIndex={visible ? 0 : -1}
            >
              <PrevChapterIcon />
            </button>
            <button
              type="button"
              className={styles.iconButton}
              onClick={props.chapters.hasNext ? props.chapters.onNext : undefined}
              aria-label={CHAPTER_NEXT_LABEL}
              aria-disabled={!props.chapters.hasNext}
              title={props.chapters.hasNext ? CHAPTER_NEXT_LABEL : CHAPTER_NEXT_NONE}
              tabIndex={visible ? 0 : -1}
            >
              <NextChapterIcon />
            </button>
          </>
        )}
        {props.autoSkipCm === null ? null : (
          <button
            type="button"
            className={`${styles.iconButton} ${styles.cmAutoButton}`}
            onClick={props.autoSkipCm.onToggle}
            aria-pressed={props.autoSkipCm.enabled}
            tabIndex={visible ? 0 : -1}
          >
            <CheckBoxIcon checked={props.autoSkipCm.enabled} />
            {CM_AUTO_SKIP_LABEL}
          </button>
        )}

        {props.immersive === null ? null : <span className={styles.immTime}>{timeText}</span>}
        <div className={styles.grow} aria-hidden="true" />

        {props.source.switchable ? (
          <PlayerMenu
            label={props.source.label}
            ariaLabel="再生する映像"
            items={props.source.items}
            selected={props.source.selected}
            onSelect={props.source.onSelect}
            visible={visible}
            onInteract={props.onInteract}
          />
        ) : (
          <span className={styles.sourceLabel}>{props.source.label}</span>
        )}
        {props.resolution === null ? null : (
          <PlayerMenu
            label={props.resolution.label}
            ariaLabel="解像度"
            items={props.resolution.items}
            selected={props.resolution.selected}
            onSelect={props.resolution.onSelect}
            footer={props.resolution.footer}
            visible={visible}
            onInteract={props.onInteract}
          />
        )}
        {props.audio === null ? null : (
          <PlayerMenu
            label={props.audio.label}
            shortLabel={props.audio.shortLabel}
            ariaLabel="音声"
            items={props.audio.items}
            selected={props.audio.selected}
            onSelect={props.audio.onSelect}
            visible={visible}
            onInteract={props.onInteract}
          />
        )}
        <ToolButtons
          capture={props.capture}
          captions={props.captions}
          dataBroadcast={props.dataBroadcast}
          visible={visible}
        />
        <button
          type="button"
          className={`${styles.iconButton} ${styles.moreButton} ${props.chapters === null ? '' : styles.moreButtonCm}`}
          onClick={() => {
            props.more.onOpen();
            props.onInteract();
          }}
          aria-label="その他"
          aria-haspopup="dialog"
          aria-expanded={props.more.open}
          title="その他"
          tabIndex={visible ? 0 : -1}
        >
          <MoreIcon />
        </button>
        {props.immersive === null ? null : (
          <button
            type="button"
            className={styles.immMore}
            onClick={() => {
              props.more.onOpen();
              props.onInteract();
            }}
            aria-label="その他"
            aria-haspopup="dialog"
            aria-expanded={props.more.open}
            title="その他"
            tabIndex={visible ? 0 : -1}
          >
            {props.immersive.moreText}
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M6 15l6-6 6 6" />
            </svg>
          </button>
        )}
        <button
          type="button"
          className={`${styles.iconButton} ${styles.speedButton}`}
          onClick={props.onCycleSpeed}
          aria-label={`再生速度${speedLabel(props.speed)}。選択すると次の速度に切り替わります。`}
          title="再生速度"
          tabIndex={visible ? 0 : -1}
        >
          {speedLabel(props.speed)}
        </button>
        <button
          type="button"
          className={`${styles.iconButton} ${styles.muteButton}`}
          onClick={props.onToggleMute}
          aria-label={props.muted ? '消音を解除' : '消音'}
          aria-pressed={props.muted}
          title={props.muted ? '消音を解除（M）' : '消音（M）'}
          tabIndex={visible ? 0 : -1}
        >
          {props.muted || props.volume === 0 ? <MutedIcon /> : <VolumeIcon />}
        </button>
        {props.showVolume ? (
          <input
            type="range"
            className={styles.volume}
            data-volume
            min={0}
            max={1}
            step={0.05}
            value={props.muted ? 0 : props.volume}
            aria-label="音量"
            aria-valuetext={`${Math.round((props.muted ? 0 : props.volume) * 100)}%`}
            tabIndex={visible ? 0 : -1}
            onChange={(event) => {
              props.onVolume(Number(event.currentTarget.value));
            }}
          />
        ) : null}
        <button
          type="button"
          className={`${styles.iconButton} ${styles.fullButton}`}
          onClick={props.onToggleFullscreen}
          aria-label={props.fullscreen ? '全画面を終了' : '全画面'}
          title={props.fullscreen ? '全画面を終了（F）' : '全画面（F）'}
          tabIndex={visible ? 0 : -1}
        >
          {props.fullscreen ? <ExitFullscreenIcon /> : <EnterFullscreenIcon />}
        </button>
      </div>
    </div>
  );
}
