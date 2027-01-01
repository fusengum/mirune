/**
 * 再生画面のプレーヤー（映像・操作部・字幕・データ放送・各種のメニューをつなぐ）。
 * 番組の詳細の再生画面（`/watch/{id}`）とイマーシブの再生画面で使用する。
 *
 * プレーヤーの位置は、画面に出すものも受け渡すものも「タイムラインの秒」（`lib/watch-timeline.ts`。タイムラインの頭からの、放送の時間で
 * 数えた秒）。streamerのセッションと続きの位置の保存は、いま再生している録画の頭からの「録画の秒」のまま
 * （録画の秒 = タイムラインの秒 − part.startSec + part.trimHeadSec）。録画が1つの線では、2つの秒は同じ値になる。
 *
 * @module
 */
'use client';

import {
  useCallback,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { useRefreshView } from '../lib/refresh-view';
import type { AudioLabel, Resolution } from '@mirune/shared/domain';
import { THROTTLE_NOTICE } from '../lib/player-catchup';
import { CHAPTER_PREV_LABEL, CM_AUTO_SKIP_SAVE_FAILED } from '../lib/watch-messages';
import { barOriginSec } from '../lib/player-line';
import { nextSpeed } from '../lib/player-seek';
import { timelineBarLayout } from '../lib/player-timeline-bar';
import { type VideoWithLegacyFullscreen, type Variant } from '../lib/player-types';
import { type WatchTimeline } from '../lib/watch-timeline';
import { describeLiveDelay } from '../lib/playback-messages';
import { REMOTE_SLOT_ID } from '../lib/player-bml';
import { isNearEnd, moreButtonText } from '../lib/immersive-player';
import { useImmersiveWatch } from './immersive/ImmersiveWatch';
import styles from './Player.module.css';
import { PlayerControls } from './PlayerControls';
import { Back30Icon, PlayIcon, PrevChapterIcon, SpinnerIcon } from './PlayerIcons';
import { CmSkipButton, CmSkipNotice } from './player/CmSkip';
import { DataBroadcastRemote } from './player/DataBroadcastRemote';
import { PlayerSheet } from './player/PlayerSheet';
import { ImmersiveCenterControls, ImmersiveTopBar } from './player/ImmersiveStage';
import {
  CaptureNoticeChip,
  FlashMark,
  NextEpisodeCard,
  StartOverlay,
  StatusChip,
} from './player/StageOverlays';
import { TranscriptOverlay } from './player/TranscriptOverlay';
import { useCapture } from './player/useCapture';
import { useStoryboard } from './player/useStoryboard';
import type { CaptionFontSource } from '../lib/caption-font';
import { useCaptions } from './player/useCaptions';
import { useDataBroadcast } from './player/useDataBroadcast';
import { useFullscreen } from './player/useFullscreen';
import { useKeyboard } from './player/useKeyboard';
import { useNextEpisode } from './player/useNextEpisode';
import { useLiveStatus } from './player/useLiveStatus';
import { useWatchRefresh } from './player/useWatchRefresh';
import type { WatchEntry } from '@mirune/shared/db';
import { usePlaybackSession } from './player/usePlaybackSession';
import { usePlayerMenus } from './player/usePlayerMenus';
import { useSceneJump } from './player/useSceneJump';
import { useTranscript } from './player/useTranscript';
import { useKeyFlash, useSurfaceTap } from './player/useSurfaceTap';

export type { Variant } from '../lib/player-types';

/** プレーヤーのprops */
interface Props {
  /** 開いている番組（見終わったときの次の回、連続再生で移ってきたかの確認に使う） */
  programId: number;
  /** 再生できる録画を放送の時間で並べた線。1つ以上の録画がある */
  timeline: WatchTimeline;
  /** 番組の先頭の時刻（録画がない区間の吹き出しの時刻に使う） */
  programStartAt: Date;
  /** 番組の終わり（タイムラインの秒）。最後の録画の終わりがこれより手前なら、再生の終わりに続きの録画を読み直す */
  programEndSec: number;
  /** DRの期限の文（録画ごとの期限のうち最も早いもの。再生する映像の一覧でDRの右に添える）。なければnull */
  broadcastHint: string | null;
  /** 最初に再生する方。放送画質が残っていればそれ、なければ変換済み */
  initialVariant: Variant;
  /** 元の映像の高さ。解像度の選択肢は、これ以下から作る */
  sourceHeight: number;
  /** 利用者の既定の解像度（再生の最初の解像度） */
  defaultResolution: Resolution;
  /** その人が選んだ字幕の字体（入っているもの）。同梱の字体で描くときはnull */
  captionFont: CaptionFontSource | null;
  /** サムネイルがあるとき、再生前の背景に使う */
  posterUrl: string | null;
  /** 続きから始める位置（タイムラインの秒）。続きがなければnull */
  resumeSec: number | null;
  /**
   * 場面から開いたときの位置（タイムラインの秒。`?t=`。docs/design/capture.md §7.3）。あれば続きより先に、再生前の面の主のボタンを
   * 「12:05から再生」にする。なければnull
   */
  sceneSec: number | null;
  /** 放送の番組情報の音声（主音声・副音声・二か国語）。音声の選択肢の名前に使う */
  audios: AudioLabel[];
  /** 利用者の「CMを自動でとばす」（人ごと、既定オフ）。CMの区間はタイムラインの録画ごと（TimelinePart.cm）から作る */
  autoSkipCm: boolean;
  /** 利用者の「字幕を表示する」（ユーザーごと） */
  captionsOn: boolean;
  /**
   * 利用者の「データ放送を自動で表示する」（ユーザーごと）。「d」を待たずに読み始め、放送側が表示した画面を出す
   */
  dataBroadcastAutoOpen: boolean;
  /**
   * 放送の字幕の行がなく、音声の文字起こしがある番組か。字幕の表示がオンなら、文字起こしを字幕の代わりに出す
   * （docs/design/playback.md §11.8）
   */
  transcript: boolean;
  /** 開いた入口（再生の記録用。lib/watch-back.tsのwatchEntryOf） */
  entry: WatchEntry;
}

/**
 * 右の列のリモコンの置き場所はページと一緒に作られ、あとから変わらないので、変化は知らせない
 *
 * @returns 見張りをやめる関数（何もしない）
 */
const noSubscribe = (): (() => void) => () => undefined;

/**
 * 変換済みの番組の再生。「再生する」を押すと、サーバーに再生の準備を頼み、できたら流す。
 * Safariはそのまま（ネイティブ）、ChromeなどMSEのあるブラウザはhls.jsで再生する。
 * 操作部は自前（Player.module.css）。再生用のファイルは頭から順に作られるので、まだできていない
 * 位置への移動は保留にし、そこまでできたら移動する（lib/player-seek.ts）。
 *
 * 役割ごとの分け先：
 *  - 計算（副作用なし）：lib/player-*.ts（追いつき・位置・選択肢・セッションの依頼・位置合わせなど）
 *  - セッションの始まり・作り直しと終わり、位置の保留と移動、`<video>`のon...の処理：
 *    components/player/usePlaybackSession.ts（状態は useSessionState、位置は usePlaybackPosition、
 *    映像の処理は useVideoEvents）
 *  - そのほかの状態と副作用のまとまり：components/player/use*.ts（追いつきと速さ・CMとチャプター・操作部の出し入れ・
 *    面のタップ・キー操作・続きの保存・失敗からの立て直し・録画中の状態・全画面・字幕・データ放送）
 *  ここには、字幕・データ放送・キー操作・メニューのつなぎと描画を残す。
 */
export function Player({
  programId,
  timeline,
  programStartAt,
  programEndSec,
  broadcastHint,
  initialVariant,
  sourceHeight,
  defaultResolution,
  captionFont,
  posterUrl,
  resumeSec,
  sceneSec,
  audios,
  autoSkipCm,
  captionsOn: initialCaptionsOn,
  dataBroadcastAutoOpen,
  transcript: transcriptAvailable,
  entry,
}: Props) {
  const stageRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<VideoWithLegacyFullscreen>(null);
  const captionLayerRef = useRef<HTMLDivElement>(null);
  const bmlLayerRef = useRef<HTMLDivElement>(null);
  /** キーボード操作を受ける範囲（映像とデータ放送のリモコン。ページのほかの部分、番組のカードなどは含めない） */
  const rootRef = useRef<HTMLDivElement>(null);
  // iPhoneはJSから音量を変えられないので、音量のつまみを出さない（操作部は再生中にしか出ないので、サーバー側の描画とは食い違わない）
  const [showVolume] = useState(
    () => typeof navigator === 'undefined' || !/iPhone|iPod/.test(navigator.userAgent),
  );
  const { keyFlash, showKeyFlash } = useKeyFlash();
  const refreshView = useRefreshView();
  // イマーシブの再生画面（docs/design/immersive-mode.md §19）の中か。通常の表示ではnull
  const immersiveWatch = useImmersiveWatch();
  const immersive = immersiveWatch !== null;
  // 録画がない区間と境目のバーの描き方（線が変わらない限り作り直さない）
  const barLayout = useMemo(
    () => timelineBarLayout(timeline, programStartAt),
    [timeline, programStartAt],
  );

  const {
    session,
    catchup,
    position,
    controls,
    playing,
    start,
    startOver,
    videoEvents,
    arrivedUnattended,
  } = usePlaybackSession({
    programId,
    timeline,
    initialVariant,
    resumeSec: sceneSec ?? resumeSec,
    scene: sceneSec !== null,
    autoSkipCm,
    captionsOn: initialCaptionsOn,
    entry,
    videoRef,
    stageRef,
    showKeyFlash,
    programEndSec,
    onReload: () => {
      refreshView();
    },
  });
  const {
    part,
    variant,
    totalSec,
    shiftSec,
    originSec,
    resolution,
    audio,
    audioNotice,
    captionsOn,
    setCaptionsOn,
    live,
    switching,
    resumeOffer,
    state,
    sessionRef,
    liveRef,
    setLive,
    boundaryNotice,
  } = session;
  const { speed, setSpeedTo } = catchup;
  const { cm, progress, pending, sync, restartAt, seekTo, seekBy, togglePlay, currentPosition } =
    position;
  // 見終わったら、同じシリーズの次の回を予告して始める（連続再生）。イマーシブは、終わりの30秒前からカードを出す（秒読みは見終わってから）
  const nextEpisode = useNextEpisode({
    programId,
    ended: state.kind === 'ended',
    preview:
      immersive &&
      state.kind === 'playing' &&
      live?.recording !== true &&
      isNearEnd(progress.positionSec, totalSec),
    arrivedUnattended,
    rootRef,
    videoRef,
    speed,
  });
  const { cmSkipIndex } = cm;
  // 「字幕から探す」のカードの場面を押したとき、同じ画面の中でその位置へ移る
  useSceneJump({ playing, seekTo, start, resumeAtRef: session.resumeAtRef });
  const { visible, reveal, setScrubbing } = controls;

  // 字幕とデータ放送（セッションごとに部品を作り直す）
  const activeSessionId = playing ? (live?.sessionId ?? null) : null;
  const captions = useCaptions({
    videoRef,
    layerRef: captionLayerRef,
    sessionId: activeSessionId,
    available: live?.captions === true,
    enabled: captionsOn,
    captionFont,
    mediaShiftSec: live?.mediaShiftSec ?? 0,
  });
  // 音声の文字起こし：放送の字幕の行がない番組で、字幕の代わりに出す。字幕のESに文字のない字幕文だけが流れる局
  // （BS11など）があるので、届いた字幕文の有無では止めない
  const transcript = useTranscript({
    videoRef,
    programId,
    variant,
    enabled: playing && captionsOn && transcriptAvailable,
    currentPosition,
  });
  const bml = useDataBroadcast({
    videoRef,
    stageRef,
    layerRef: bmlLayerRef,
    sessionId: activeSessionId,
    available: live?.dataBroadcast === true,
    mediaShiftSec: live?.mediaShiftSec ?? 0,
    autoOpen: dataBroadcastAutoOpen,
  });
  // 再生画面の右の列にあるリモコンの置き場所（なければ映像の下に出す）
  const remoteSlot = useSyncExternalStore(
    noSubscribe,
    () => document.getElementById(REMOTE_SLOT_ID),
    () => null,
  );
  const videoBoxStyle =
    bml.open && bml.videoStyle !== null
      ? { ...bml.videoStyle, right: 'auto', bottom: 'auto' }
      : undefined;

  // この場面のキャプチャ（字幕を表示していれば、その時刻の字幕を重ねる。docs/design/capture.md）
  const capture = useCapture({
    videoRef,
    mediaId: part[variant]?.mediaId ?? null,
    pendingRecordSec: pending,
    originSec,
    currentLineSec: currentPosition,
    snapshotCaptions: captionsOn ? captions.snapshotPng : null,
  });

  // ストーリーボード（いま再生している実体のもの。なければ同じ録画のもう一方。どちらにもなければnullで、時刻だけ）
  const storyboardCandidates = [
    part[variant]?.mediaId,
    part[variant === 'broadcast' ? 'converted' : 'broadcast']?.mediaId,
  ].filter((id): id is number => id !== undefined);
  const storyboard = useStoryboard(storyboardCandidates, {
    shiftSec,
    fromSec: part.startSec,
    toSec: part.startSec + part.durationSec,
  });

  // 録画中の番組：読める範囲と生放送からの遅れを、定期的に取り直す
  useLiveStatus({ live, sessionRef, liveRef, setLive });
  // 録画が終わったとき、続きの録画が増えるのを拾うために、画面の元の情報を取り直す（プレーヤーは作り直さない）
  useWatchRefresh({
    liveRecording: live === null ? null : live.recording,
    timelineRecording: timeline.recording,
    programEndsAtMs: programStartAt.getTime() + timeline.offsetMs + programEndSec * 1000,
    refresh: () => {
      refreshView();
    },
  });

  // ---- 音・全画面 ----

  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (video === null) return;
    video.muted = !video.muted;
    sync();
  }, [sync]);

  const setVolume = useCallback(
    (value: number) => {
      const video = videoRef.current;
      if (video === null) return;
      video.volume = value;
      video.muted = value === 0;
      sync();
    },
    [sync],
  );

  const { fullscreen, toggleFullscreen } = useFullscreen(videoRef);

  // ---- 操作部の出し入れ・面のタップ・キーボード ----

  const onStagePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && playing) reveal();
  };

  const { tapSeek, onSurfacePointerUp, onSurfaceDoubleClick } = useSurfaceTap({
    playing,
    dataBroadcastOpen: bml.open,
    togglePlay,
    reveal,
    toggleControlsByTap: controls.toggleControlsByTap,
    seekBy,
    toggleFullscreen,
  });

  /** 字幕の表示を切り替えて保存する（人ごと）。保存できなければ元に戻して知らせる */
  const captionsRef = useRef(initialCaptionsOn);
  const toggleCaptions = useCallback(() => {
    const next = !captionsRef.current;
    captionsRef.current = next;
    setCaptionsOn(next);
    const revert = () => {
      captionsRef.current = !next;
      setCaptionsOn(!next);
      showKeyFlash({ side: 'center', text: CM_AUTO_SKIP_SAVE_FAILED });
    };
    void fetch('/api/me/captions', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ captionsOn: next }),
    })
      .then((response) => {
        if (!response.ok) revert();
      })
      .catch(revert);
  }, [setCaptionsOn, showKeyFlash]);

  const hasCaptionControl = live?.captions === true || captions.hasCaptions || transcriptAvailable;

  useKeyboard({
    playing,
    rootRef,
    videoRef,
    bml,
    seekBy,
    togglePlay,
    setVolume,
    toggleMute,
    toggleFullscreen,
    toggleCaptions,
    captionsOn,
    hasCaptionControl,
    showVolume,
    showKeyFlash,
    reveal,
  });

  const pausedByUser = playing && progress.paused && pending === null;
  const showBmlLoading = bml.loading && switching === null && pending === null && !progress.stalled;

  // 録画中の番組の案内（読める範囲の先は生放送より何秒前か）。音声の一時的な案内があればそちらを優先する
  // 端の近くで等速に落としているときは、その案内（録画中の番組。Safariのそのままの再生のみ）
  const throttleNote =
    catchup.throttled && speed > 1 && live?.recording === true ? THROTTLE_NOTICE : null;
  const liveNote =
    boundaryNotice ??
    audioNotice ??
    throttleNote ??
    (live?.recording === true ? describeLiveDelay(live.delaySec) : null);

  const { resolutionMenu, audioMenu, sourceMenu, speedMenu } = usePlayerMenus({
    variant,
    timeline,
    broadcastHint,
    sourceHeight,
    defaultResolution,
    resolution,
    audios,
    audioCount: live?.audioCount ?? 0,
    audio,
    speed,
    setSpeedTo,
    restartAt,
    currentPosition,
  });

  return (
    <div className={`${styles.player} ${immersive ? styles.immPlayer : ''}`}>
      <div ref={rootRef} className={styles.playerMain}>
        {/* 映像の枠（操作部はこの中で、変えない） */}
        <div
          ref={stageRef}
          // クリックしたあとのフォーカスをここに置く（キーボード操作は、フォーカスがこの中にあるか、どこにもないときに効く）
          tabIndex={-1}
          data-player-stage=""
          className={`${styles.stage} ${fullscreen ? styles.stageFull : ''} ${playing && !visible ? styles.stageQuiet : ''}`}
          onPointerMove={onStagePointerMove}
          {...(posterUrl === null ? {} : { style: { backgroundImage: `url(${posterUrl})` } })}
        >
          <video
            ref={videoRef}
            className={`${styles.video} ${playing ? '' : styles.hidden}`}
            playsInline
            preload="none"
            aria-label="映像"
            // データ放送が開いている間は、BMLの画面が指す枠に映像を縮める
            style={videoBoxStyle}
            // 見終わったのか、伸びている途中のプレイリストの端に追いついただけか、見分けるのはonEnded
            {...videoEvents}
          />

          {/* 字幕は面の大きさに合わせて描かれるので、映像と同じ枠に置く */}
          <div
            ref={captionLayerRef}
            className={styles.captionLayer}
            style={videoBoxStyle}
            aria-hidden="true"
          />
          {playing ? (
            <TranscriptOverlay
              text={transcript.text}
              notice={transcript.notice}
              aboveControls={visible}
            />
          ) : null}
          <div
            ref={bmlLayerRef}
            className={`${styles.bmlLayer} ${bml.open ? '' : styles.bmlHidden}`}
            style={{
              width: bml.screen.width,
              height: bml.screen.height,
              transform: `translate(${bml.screen.x}px, ${bml.screen.y}px) scale(${bml.screen.scale})`,
            }}
            aria-label="データ放送"
          />

          {playing ? (
            <div
              className={styles.surface}
              onPointerUp={onSurfacePointerUp}
              onDoubleClick={onSurfaceDoubleClick}
              aria-hidden="true"
            />
          ) : null}

          {pausedByUser ? (
            <button type="button" className={styles.bigPlay} onClick={togglePlay} aria-label="再生">
              <PlayIcon />
            </button>
          ) : null}

          {playing && tapSeek !== null ? (
            <FlashMark key={tapSeek.key} side={tapSeek.side} text={`${tapSeek.sec}秒`} />
          ) : null}

          {playing && keyFlash !== null ? (
            <FlashMark key={keyFlash.key} side={keyFlash.side} text={keyFlash.text} />
          ) : null}

          {playing && switching !== null ? (
            <StatusChip spinner>{switching}</StatusChip>
          ) : playing && pending !== null ? (
            <StatusChip spinner>この位置の映像を準備中です。</StatusChip>
          ) : playing && progress.stalled ? (
            <StatusChip spinner>読み込み中です。</StatusChip>
          ) : playing && catchup.throttleChip ? (
            <StatusChip spinner={false}>{THROTTLE_NOTICE}</StatusChip>
          ) : null}

          {/*
           * 映像の右下：データ放送の読み込みの表示（テレビと同じく小さく。真ん中に出すと見るのを邪魔する）と、
           * CMの「スキップ」・自動でとばしたときの知らせ。縦に積んでぶつからないようにする
           */}
          {(playing && (showBmlLoading || cm.cmNotice !== null || cmSkipIndex !== null)) ||
          (immersive && nextEpisode !== null) ? (
            <div className={`${styles.corner} ${visible ? styles.cornerAboveControls : ''}`}>
              {playing && showBmlLoading ? (
                <div className={styles.cornerChip} role="status">
                  <span className={styles.cornerSpinner}>
                    <SpinnerIcon />
                  </span>
                  データ放送の読み込み中
                </div>
              ) : null}
              {!playing ? null : cm.cmNotice !== null ? (
                <CmSkipNotice
                  key={cm.cmNotice.key}
                  onBack={cm.backToCm}
                  onExpire={cm.expireCmNotice}
                />
              ) : cmSkipIndex !== null ? (
                <CmSkipButton
                  key={cmSkipIndex}
                  onSkip={() => {
                    cm.onSkipCm(cmSkipIndex);
                  }}
                />
              ) : null}
              {/* イマーシブ：次の回のカードは右下に（通常の表示は、見終わったあとの中央の面） */}
              {immersive && nextEpisode !== null ? <NextEpisodeCard next={nextEpisode} /> : null}
            </div>
          ) : null}

          {playing && capture.notice !== null ? (
            <CaptureNoticeChip
              key={capture.notice.key}
              notice={capture.notice}
              aboveControls={visible}
              onHold={capture.holdNotice}
            />
          ) : null}

          {playing && liveNote !== null ? (
            <p
              // 録画の境目の案内は、操作部が隠れていても出す
              className={`${styles.liveNote} ${visible || boundaryNotice !== null ? '' : styles.liveNoteHidden}`}
              role="status"
              data-reader={live?.recording === true ? 'recording' : undefined}
            >
              {liveNote}
            </p>
          ) : null}

          {playing && bml.open && ((fullscreen && visible) || (immersive && !fullscreen)) ? (
            <DataBroadcastRemote
              className={`${styles.remoteOverlay} ${immersive ? `${styles.remoteImm} ${visible ? '' : styles.remoteImmQuiet}` : ''}`}
              onKey={(key) => {
                bml.sendKey(key);
              }}
              onClose={bml.toggle}
            />
          ) : null}

          {playing && immersive ? (
            <ImmersiveCenterControls
              visible={visible}
              paused={progress.paused}
              onTogglePlay={togglePlay}
              onSeekBy={seekBy}
              onInteract={reveal}
            />
          ) : null}
          {playing ? (
            <PlayerControls
              totalSec={totalSec}
              originSec={barOriginSec(part, originSec)}
              resolution={resolutionMenu}
              source={sourceMenu}
              audio={audioMenu}
              capture={{ busy: capture.busy, onCapture: capture.capture }}
              captions={
                hasCaptionControl ? { enabled: captionsOn, onToggle: toggleCaptions } : null
              }
              dataBroadcast={bml.available ? { open: bml.open, onToggle: bml.toggle } : null}
              cmSegments={cm.cmSegments}
              storyboard={storyboard}
              gaps={barLayout.gaps}
              barMask={barLayout.mask}
              autoSkipCm={cm.autoSkipControl}
              chapters={cm.chapterControl}
              positionSec={progress.positionSec}
              availableSec={progress.availableSec}
              buffered={progress.buffered}
              pendingSec={pending === null ? null : pending + shiftSec}
              paused={progress.paused}
              muted={progress.muted}
              volume={progress.volume}
              speed={speed}
              fullscreen={fullscreen}
              showVolume={showVolume}
              more={{ open: controls.moreOpen, onOpen: controls.openMore }}
              immersive={
                immersive
                  ? { moreText: moreButtonText(sourceMenu.label, resolutionMenu?.label ?? null) }
                  : null
              }
              visible={visible}
              onTogglePlay={togglePlay}
              onSeekTo={seekTo}
              onSeekBy={seekBy}
              onCycleSpeed={() => {
                setSpeedTo(nextSpeed(speed));
              }}
              onToggleMute={toggleMute}
              onVolume={setVolume}
              onToggleFullscreen={toggleFullscreen}
              onScrubbing={(scrubbing) => {
                setScrubbing(scrubbing);
                reveal();
              }}
              onInteract={reveal}
            />
          ) : null}
          {playing ? (
            <PlayerSheet
              open={controls.moreOpen}
              source={sourceMenu}
              resolution={resolutionMenu}
              audio={audioMenu}
              speed={speedMenu}
              autoSkipCm={cm.autoSkipControl}
              back={
                cm.chapterControl === null
                  ? {
                      label: '30秒戻る',
                      icon: <Back30Icon />,
                      onClick: () => {
                        seekBy(-30);
                      },
                    }
                  : {
                      label: CHAPTER_PREV_LABEL,
                      icon: <PrevChapterIcon />,
                      onClick: cm.chapterControl.onPrevious,
                    }
              }
              onClose={controls.closeMore}
            />
          ) : (
            <StartOverlay
              state={state}
              resumeOffer={resumeOffer}
              scene={sceneSec !== null}
              // イマーシブは、見終わった面は「もう一度視聴」のみにして、次の回は右下のカード（上のcorner）に出す
              next={immersive ? null : nextEpisode}
              onStart={start}
              onStartOver={startOver}
            />
          )}
          {immersive ? (
            <ImmersiveTopBar
              visible={visible || !playing}
              playing={playing}
              tools={{
                capture: { busy: capture.busy, onCapture: capture.capture },
                captions: hasCaptionControl
                  ? { enabled: captionsOn, onToggle: toggleCaptions }
                  : null,
                dataBroadcast: bml.available ? { open: bml.open, onToggle: bml.toggle } : null,
              }}
              onMore={() => {
                controls.openMore();
                reveal();
              }}
              onInteract={reveal}
            />
          ) : null}
        </div>
        {playing && bml.open && !fullscreen && !immersive ? (
          <>
            {/* 右の列があるときは、右の列が下に回る1列の幅でだけ映像の下に出す。場所を取らない横一列にする */}
            <div className={remoteSlot === null ? undefined : styles.remoteBelowNarrow}>
              <DataBroadcastRemote
                onKey={(key) => {
                  bml.sendKey(key);
                }}
                onClose={bml.toggle}
              />
            </div>
            {remoteSlot === null
              ? null
              : createPortal(
                  <DataBroadcastRemote
                    shape="handset"
                    onKey={(key) => {
                      bml.sendKey(key);
                    }}
                    onClose={bml.toggle}
                  />,
                  remoteSlot,
                )}
          </>
        ) : null}
      </div>
    </div>
  );
}
