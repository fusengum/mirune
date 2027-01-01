/**
 * 再生セッション全体のフック（再生画面）。
 *
 * 始まり（`begin`）・作り直し・終わり（`teardown`・`endSession`・`stop`）・失敗・ハートビートと、それをつなぐ
 * 状態（`useSessionState`）・追いつき・位置の保留と移動（`usePlaybackPosition`）・続きの保存・失敗からの立て直しを
 * まとめる。Safari（そのままの再生）の始まり方（マスターのプレイリスト、続きからは`loadedmetadata`のあとで
 * 1度だけ位置合わせ）は`lib/player-attach.ts`が持つ。ここでは呼ぶだけ。
 *
 * セッションは`POST /api/playback/sessions`で作り、`POST /api/playback/sessions/{id}/touch`でハートビートを送り、
 * `POST /api/playback/sessions/{id}/end`で終える。
 *
 * @see docs/design/playback.md §2
 * @see docs/design/split-recordings.md §5
 * @module
 */

'use client';

import type Hls from 'hls.js';
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { DEFAULT_AUDIO } from '@mirune/shared/playback';
import { attachNative } from '../../lib/player-attach';
import { CM_PREV_AT_START_SEC } from '../../lib/player-cm';
import { detectCodecs } from '../../lib/player-codecs';
import { chooseEngine } from '../../lib/player-engine';
import { finishedPositionSec, isNearEnd } from '../../lib/player-end';
import { clampPartStart, partOf, startPoint } from '../../lib/player-line';
import type { KeyFlash } from '../../lib/player-keys';
import { requestSession } from '../../lib/player-session';
import { clearPlayNext, peekPlayNext } from '../../lib/play-next';
import { decideAudioRestart, retryStartSec } from '../../lib/player-recovery';
import {
  AUDIO_FALLBACK_NOTICE,
  AUDIO_RESTART_NOTICE,
  AUDIO_NOTICE_MS,
  type BeginOptions,
  HEARTBEAT_MS,
  initialProgress,
} from '../../lib/player-types';
import { createPlayTrace } from '../../lib/play-trace';
import {
  BROADCAST_FALLBACK_NOTICE,
  messageFor,
  playbackMessages,
} from '../../lib/playback-messages';
import { type WatchTimeline, effectiveVariant, toLineSec } from '../../lib/watch-timeline';
import {
  CONTINUED_NOTICE,
  NEXT_PART_LOADING,
  SWITCHED_TO_BROADCAST_NOTICE,
  SWITCHED_TO_CONVERTED_NOTICE,
  gapSkippedNotice,
} from '../../lib/watch-messages';
import { createHls } from './create-hls';
import { useCatchup } from './useCatchup';
import { useControls } from './useControls';
import { useMediaRecovery } from './useMediaRecovery';
import { usePlaybackPosition } from './usePlaybackPosition';
import type { WatchEntry } from '@mirune/shared/db';
import { usePositionSave } from './usePositionSave';
import { useSessionState } from './useSessionState';
import { useVideoEvents } from './useVideoEvents';

/** {@link usePlaybackSession}の引数 */
interface Options {
  /** 開いている番組（連続再生で移ってきたかの確認に使う） */
  programId: number;
  /** 再生する番組の時間軸（録画の分かれ方とCMの区間） */
  timeline: WatchTimeline;
  /** 最初に再生する方。放送画質が残っていればそれ、なければ変換済み */
  initialVariant: 'broadcast' | 'converted';
  /** 続きから始める位置（タイムラインの秒）。続きがなければnull */
  resumeSec: number | null;
  /** resumeSecが場面の位置（`?t=`）で、続きではない（「続きから再生しています」を出さない） */
  scene?: boolean;
  /** 利用者の「CMを自動でとばす」 */
  autoSkipCm: boolean;
  /** 利用者の「字幕を表示する」 */
  captionsOn: boolean;
  /** 開いた入口（再生の記録用） */
  entry: WatchEntry;
  /** 再生する映像の要素 */
  videoRef: RefObject<HTMLVideoElement | null>;
  /** 映像の面 */
  stageRef: RefObject<HTMLElement | null>;
  /** キー操作の結果を画面に一時表示する */
  showKeyFlash: (flash: KeyFlash) => void;
  /** 番組の終わり（タイムラインの秒）。最後の録画の終わりがこれより手前なら、続きの録画が増えていないか読み直す */
  programEndSec: number;
  /** ページのデータを読み直す（router.refresh）。新しい線がtimelineとして渡ってくる */
  onReload: () => void;
}

/** 最後の録画の終わりが番組の終わりよりこの秒数以上手前なら、続きの録画が増えていないか1回だけ読み直す */
const RELOAD_GAP_SEC = 30;
/** 読み直した結果が届かないときに、見終わったことにするまでの時間 */
const RELOAD_WAIT_MS = 8_000;

/**
 * サーバーの再生を終える通知を送る。ページを離れるときも届くよう`sendBeacon`を使う。
 *
 * @param sessionId 終えるセッションのid
 */
function sendEnd(sessionId: string): void {
  const url = `/api/playback/sessions/${sessionId}/end`;
  if (!navigator.sendBeacon(url)) {
    void fetch(url, { method: 'POST', keepalive: true }).catch(() => undefined);
  }
}

/**
 * 再生セッションの始まり・作り直し・終わり・失敗を扱い、再生画面が使う状態と操作を返す。
 *
 * @param input 番組・時間軸・続きの位置・ユーザーの設定・映像の要素など
 * @returns セッション・追いつき・位置・操作部・映像のイベントの各フックの結果、`playing`、「再生する」「始めから」の操作、連続再生で移ってきた回数
 */
export function usePlaybackSession({
  programId,
  timeline,
  initialVariant,
  resumeSec,
  scene = false,
  autoSkipCm,
  captionsOn,
  entry,
  videoRef,
  stageRef,
  showKeyFlash,
  programEndSec,
  onReload,
}: Options) {
  const session = useSessionState({
    timeline,
    videoRef,
    initialVariant,
    resumeSec,
    captionsOn,
  });
  const {
    state,
    setState,
    setSwitching,
    setLive,
    setResolution,
    setAudio,
    setAudioNotice,
    setOriginSec,
    setPartIndex,
    setVariant,
    setResumeOffer,
    partIndexRef,
    variantRef,
    wantedRef,
    showBoundaryNotice,
    audioRef,
    audioNoticeTimerRef,
    sessionRef,
    hlsRef,
    playlistCompleteRef,
    recoveredAtRef,
    heartbeatRef,
    pauseTimerRef,
    pendingRef,
    originRef,
    resolutionRef,
    chosenResolutionRef,
    liveRef,
    resumeAtRef,
    lastPositionRef,
    traceRef,
    beginRef,
    nearEndRef,
    finishRef,
    failRef,
    lineOf,
    partTotalOf,
    mediaIdOf,
    readAvailability,
  } = session;
  const playing = state.kind === 'playing';
  /** いまのセッションを、音声のフィルターを作り直さない指定で始めたか */
  const keepAudioFiltersRef = useRef(false);
  /** 音声の形式の変化で止まって作り直した位置（タイムラインの秒）。なければnull */
  const audioRestartAtRef = useRef<number | null>(null);
  /** 端で伸びが止まったときの確かめ（beginのあとで決まる） */
  const stalledRef = useRef<() => void>(() => undefined);

  // 端に追いついたときの扱いと、再生の速さ
  const catchup = useCatchup({
    videoRef,
    sessionRef,
    pendingRef,
    originRef,
    liveRef,
    readAvailability,
    partTotalOf,
    finishRef,
    failRef,
    stalledRef,
  });
  const { speedRef, rateReadyRef, engineRef, playlistUrlRef, resetCatchup } = catchup;

  const position = usePlaybackPosition({
    timeline,
    session,
    catchup,
    videoRef,
    stageRef,
    showKeyFlash,
    autoSkipCm,
    playing,
  });
  const { sync, setProgress, clearPending } = position;
  const { cmPrevRef } = position.cm;

  const controls = useControls({
    videoRef,
    pendingRef,
    paused: position.progress.paused,
    pending: position.pending !== null,
  });
  const { setControlsVisible } = controls;

  const { postPosition, savePosition } = usePositionSave({
    videoRef,
    sessionRef,
    pendingRef,
    originRef,
    lastPositionRef,
    variantRef,
    mediaIdOf,
    playing,
    entry,
  });

  /** 画面側の後片づけ。サーバーへの終了の通知はendSessionが別に行う */
  const teardown = useCallback(
    (keepAtLineSec?: number) => {
      if (heartbeatRef.current !== null) clearInterval(heartbeatRef.current);
      if (pauseTimerRef.current !== null) clearTimeout(pauseTimerRef.current);
      heartbeatRef.current = null;
      pauseTimerRef.current = null;
      clearPending();
      playlistCompleteRef.current = null;
      recoveredAtRef.current = null;
      resetCatchup();
      hlsRef.current?.destroy();
      hlsRef.current = null;
      const video = videoRef.current;
      if (video !== null) {
        video.pause();
        video.removeAttribute('src');
        video.load();
      }
      originRef.current = 0;
      setOriginSec(0);
      // 始め直すときは、位置をそのまま見せる（バーが0に戻らないように）
      setProgress(
        keepAtLineSec === undefined
          ? initialProgress
          : { ...initialProgress, positionSec: keepAtLineSec, paused: false },
      );
    },
    [
      clearPending,
      resetCatchup,
      setProgress,
      setOriginSec,
      videoRef,
      heartbeatRef,
      pauseTimerRef,
      playlistCompleteRef,
      recoveredAtRef,
      hlsRef,
      originRef,
    ],
  );

  /**
   * 再生の始まり（begin）の世代。終えるか、次の始まりで進める。beginは応答を待った後に世代が進んでいれば、
   * 届いたセッションを終えて何もしない（画面を離れた後に再生が始まり、ハートビートが止まらずに席を占め続けるのを防ぐ）
   */
  const generationRef = useRef(0);

  /** サーバーの再生を終える */
  const endSession = useCallback(() => {
    const id = sessionRef.current;
    sessionRef.current = null;
    if (id !== null) sendEnd(id);
  }, [sessionRef]);

  /** 画面側の後片づけをして、サーバーの再生を終える */
  const stop = useCallback(() => {
    generationRef.current += 1;
    teardown();
    endSession();
    liveRef.current = null;
    setLive(null);
    setSwitching(null);
  }, [teardown, endSession, liveRef, setLive, setSwitching]);

  /** 最後まで見たものとして終える：見終わった位置（タイムラインの全長）を保存し、「最後まで再生しました」にする */
  const completePlayback = useCallback(() => {
    postPosition(finishedPositionSec(partTotalOf()), false);
    resumeAtRef.current = 0;
    lastPositionRef.current = 0;
    stop();
    setState({ kind: 'ended' });
  }, [postPosition, partTotalOf, stop, resumeAtRef, lastPositionRef, setState]);

  /** 次の録画があれば、その実体で新しいセッションを始める（席は増えない。split-recordings.md §5.2）。なければfalse */
  const advanceToNextPart = useCallback((): boolean => {
    const next = timeline.parts[partIndexRef.current + 1];
    if (next === undefined) return false;
    // 切り替えの途中（sessionRefがnull）で重ねて呼ばれたときは何もしない
    if (sessionRef.current === null) return true;
    const gap = timeline.gaps.find((g) => g.endSec === next.startSec);
    void beginRef.current?.({
      variant: wantedRef.current,
      resolution: chosenResolutionRef.current ?? resolutionRef.current,
      startSec: next.startSec,
      restart: true,
      notice: NEXT_PART_LOADING,
      autoplay: true,
      ...(gap === undefined ? {} : { afterNotice: gapSkippedNotice(gap) }),
    });
    return true;
  }, [timeline, partIndexRef, sessionRef, beginRef, wantedRef, resolutionRef, chosenResolutionRef]);

  /** 読み直しの結果を待っているか（待っている間の状態と、待ちの打ち切り） */
  const reloadWaitRef = useRef<{ lastCount: number; timer: ReturnType<typeof setTimeout> } | null>(
    null,
  );
  /** 読み直しは、ページを開いている間に1回だけ */
  const reloadedRef = useRef(false);

  /**
   * セグメントを作るプロセスが音声の形式の変化で止まっていないかサーバーに尋ね、止まっていれば、いまの位置から音声のフィルターの
   * 作り直しの指定を反対にして作り直す（受信の欠けで壊れた音声のフレームを通すため）。尋ねている間にセッションが替わったら
   * staleを返す（何もしない）
   */
  const restartIfAudioFailed = useCallback(async (): Promise<
    'restarted' | 'not-failed' | 'stale'
  > => {
    const sessionId = sessionRef.current;
    if (sessionId === null) return 'not-failed';
    const body = (await fetch(`/api/playback/sessions/${sessionId}/status`)
      .then((response) => (response.ok ? response.json() : null))
      .catch(() => null)) as { audioFormatFailed?: boolean } | null;
    if (sessionRef.current !== sessionId) return 'stale';
    const positionSec = lineOf(lastPositionRef.current);
    const next = decideAudioRestart({
      failed: body?.audioFormatFailed === true,
      keepAudioFilters: keepAudioFiltersRef.current,
      positionSec,
      lastRestartSec: audioRestartAtRef.current,
    });
    if (next === null) return 'not-failed';
    audioRestartAtRef.current = positionSec;
    void beginRef.current?.({
      variant: variantRef.current,
      resolution: resolutionRef.current,
      startSec: positionSec,
      restart: true,
      notice: AUDIO_RESTART_NOTICE,
      autoplay: true,
      keepAudioFilters: next.keepAudioFilters,
    });
    return 'restarted';
  }, [sessionRef, lineOf, lastPositionRef, beginRef, variantRef, resolutionRef]);

  // 端で伸びが止まったとき（ffmpegがプレイリストを閉じずに止まったとき）
  useEffect(() => {
    stalledRef.current = () => {
      void restartIfAudioFailed();
    };
  }, [restartIfAudioFailed]);

  /** finishPlaybackの続き（次の録画へ進む、読み直す、最後まで再生したことにする） */
  const finishNow = useCallback(() => {
    if (advanceToNextPart()) return;
    if (
      !reloadedRef.current &&
      liveRef.current?.recording !== true &&
      programEndSec - timeline.totalSec >= RELOAD_GAP_SEC
    ) {
      reloadedRef.current = true;
      setSwitching(NEXT_PART_LOADING);
      reloadWaitRef.current = {
        lastCount: timeline.parts.length,
        timer: setTimeout(() => {
          reloadWaitRef.current = null;
          setSwitching(null);
          completePlayback();
        }, RELOAD_WAIT_MS),
      };
      onReload();
      return;
    }
    completePlayback();
  }, [
    advanceToNextPart,
    completePlayback,
    liveRef,
    programEndSec,
    timeline,
    setSwitching,
    onReload,
  ]);

  /**
   * 最後まで再生した（`ended`）、または終わりの近くで映像のエラーになった（最後のセグメントの復号に失敗して`ended`が来ない）。
   * 次の録画があればそこへ進む（録画の終わり。split-recordings.md §5.2）。最後の録画の終わりが番組の終わりより手前なら、続きの録画が増えて
   * いないか1回だけ読み直す（split-recordings.md §5.4）。それもなければ、見終わった位置（全長）を保存し、「最後まで再生しました」にする
   * （サーバーが「見終わった」と判定する）。
   */
  const finishPlayback = useCallback(() => {
    // 番組の途中で終わったときは、セグメントを作るプロセスが音声の形式の変化で止まり、ffmpegがプレイリストを閉じたことがある。
    // 先にサーバーに尋ね、止まっていれば作り直す
    if (!isNearEnd(lastPositionRef.current, partTotalOf(), liveRef.current?.recording === true)) {
      void restartIfAudioFailed().then((result) => {
        if (result === 'not-failed') finishNow();
      });
      return;
    }
    finishNow();
  }, [restartIfAudioFailed, lastPositionRef, partTotalOf, liveRef, finishNow]);

  // 読み直した線が届いたとき：録画が増えていればそこへ進み、なければ最後まで再生したことにする
  useEffect(() => {
    const waiting = reloadWaitRef.current;
    if (waiting === null || timeline.parts.length === waiting.lastCount) return;
    clearTimeout(waiting.timer);
    reloadWaitRef.current = null;
    if (timeline.parts.length > waiting.lastCount && advanceToNextPart()) return;
    setSwitching(null);
    completePlayback();
  }, [timeline, advanceToNextPart, completePlayback, setSwitching]);
  useEffect(
    () => () => {
      if (reloadWaitRef.current !== null) clearTimeout(reloadWaitRef.current.timer);
    },
    [],
  );

  /** 終わりの近くか（録画中の番組は全長が終わりではないので除く） */
  const nearEnd = useCallback(
    (): boolean =>
      isNearEnd(lastPositionRef.current, partTotalOf(), liveRef.current?.recording === true),
    [partTotalOf, lastPositionRef, liveRef],
  );

  useEffect(() => {
    nearEndRef.current = nearEnd;
    finishRef.current = finishPlayback;
  }, [nearEnd, finishPlayback, nearEndRef, finishRef]);

  // 後片づけは最新の関数をrefで持ち、本当にアンマウントするときだけ止める（refreshでタイムラインの参照が変わるたびに
  // 作り直すと、cleanupがセッションを終えてしまう）
  const exitRef = useRef({ savePosition, endSession, stop });
  useEffect(() => {
    exitRef.current = { savePosition, endSession, stop };
  });
  useEffect(() => {
    const onPageHide = () => {
      exitRef.current.savePosition(true);
      exitRef.current.endSession();
    };
    // iPhoneのSafariは、アプリの切り替えやタブを閉じるときにpagehideが来ないことがあるので、隠れたときにも保存する
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') exitRef.current.savePosition(true);
    };
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibility);
      // 画面の中の移動（別の番組へ）で離れるときも保存する
      exitRef.current.savePosition();
      exitRef.current.stop();
    };
  }, []);

  /** 再生を諦めてエラーの表示にする（止まった位置は続きとして覚える） */
  const fail = useCallback(
    (message: string) => {
      // 「もう一度再生する」で、止まった位置から続けられるように覚えておく
      if (sessionRef.current !== null) {
        resumeAtRef.current = lineOf(lastPositionRef.current);
        // エラーで映像が空になる前の位置を、続きの位置として保存しておく
        savePosition();
      }
      stop();
      setState({ kind: 'error', message });
    },
    [stop, savePosition, lineOf, sessionRef, resumeAtRef, lastPositionRef, setState],
  );

  useEffect(() => {
    failRef.current = fail;
  }, [fail, failRef]);

  const { failureRef, reportError, handleMediaFailure } = useMediaRecovery({
    videoRef,
    hlsRef,
    sessionRef,
    variantRef,
    resolutionRef,
    lastPositionRef,
    beginRef,
    recoveredAtRef,
    mediaIdOf,
    lineOf,
    fail,
  });

  /**
   * 再生を始める（始め直す）。startSecはタイムラインの秒で、始める録画とその録画の秒は線から決める。解像度の切り替え、放送画質と変換済みの切り替え、
   * 離れた位置への移動は、いまのセッションを終えて同じ依頼で新しいセッションを始める（replaceSessionId）。
   * プレーヤーは新しいプレイリストに差し替えて、同じ位置から続ける。
   */
  const begin = useCallback(
    async (options: BeginOptions) => {
      const video = videoRef.current;
      if (video === null) return;
      const at = startPoint(timeline, options.startSec);
      const targetPart = partOf(timeline, at.partIndex);
      // 選んだ映像がその録画になければ、もう一方で始める（再生できる映像は必ずどちらか）
      const targetVariant = effectiveVariant(targetPart, options.variant);
      if (targetVariant === null) return;
      const target = targetPart[targetVariant];
      if (target === null) return;
      // 録画をまたぐ始め直しで映像の種類が変わるときは、映像の上に案内を出す（split-recordings.md §6.1）
      const crossedPart = options.restart && at.partIndex !== partIndexRef.current;
      const variantChanged = crossedPart && targetVariant !== variantRef.current;
      wantedRef.current = options.variant;
      const traced = { kind: options.restart ? '切り替え' : '開始', trace: createPlayTrace() };
      traceRef.current = traced;
      // 録画の秒。前の録画と重なって切った頭より手前、終わりの1秒より先は始めない
      const startSec = clampPartStart(targetPart, at.partSec);
      const startLineSec = toLineSec(timeline, at.partIndex, startSec);
      const replaceId = sessionRef.current;
      sessionRef.current = null;
      generationRef.current += 1;
      const generation = generationRef.current;
      /**
       * 待っている間に、終えられたか次の始まりに替わったかを返す。
       *
       * @returns 終えられたか次の始まりに替わっていれば`true`
       */
      const stale = () => generationRef.current !== generation;
      teardown(options.restart ? startLineSec : undefined);
      if (options.restart) setSwitching(options.notice ?? playbackMessages.unavailable);
      else setState({ kind: 'starting' });
      partIndexRef.current = at.partIndex;
      setPartIndex(at.partIndex);
      variantRef.current = targetVariant;
      setVariant(targetVariant);
      // 先頭から始めるときは、0秒から始まるCMの区間も「頭を越えた」とみなす（「始めから」の0秒が区間の中なら、とばす）。
      // 続きからと始め直しは、区間の中から始めてもとばさない
      cmPrevRef.current = !options.restart && startLineSec === 0 ? CM_PREV_AT_START_SEC : null;
      resumeAtRef.current = startLineSec;
      lastPositionRef.current = startSec;
      if (options.audio !== undefined) {
        audioRef.current = options.audio;
        setAudio(options.audio);
      }
      keepAudioFiltersRef.current = options.keepAudioFilters === true;

      // 再生のしかた（hls.jsかSafariのネイティブか）と、この端末が再生できる映像のコーデックを、ブラウザに
      // 問い合わせて決める。依頼に載せて、HEVCを再生できればHEVCで、できなければH.264で送ってもらう
      let HlsClass: typeof Hls;
      let engine: ReturnType<typeof chooseEngine>;
      let codecs: ReturnType<typeof detectCodecs>;
      try {
        ({ default: HlsClass } = await import('hls.js'));
        if (stale()) {
          if (replaceId !== null) sendEnd(replaceId);
          return;
        }
        traced.trace.mark('hls.jsの読み込み');
        engine = chooseEngine({
          userAgent: navigator.userAgent,
          maxTouchPoints: navigator.maxTouchPoints,
          nativeHls: video.canPlayType('application/vnd.apple.mpegurl') !== '',
          hlsJs: HlsClass.isSupported(),
        });
        if (engine === 'unsupported') {
          fail('このブラウザでは再生できません。SafariまたはChromeでお試しください。');
          return;
        }
        engineRef.current = engine;
        // Safariのそのままの再生は、速さを再生が始まってから入れる（onPlaying）
        rateReadyRef.current = engine !== 'native';
        const probe = {
          engine,
          isTypeSupported:
            typeof MediaSource === 'undefined'
              ? null
              : (type: string) => MediaSource.isTypeSupported(type),
          canPlayType: (type: string) => video.canPlayType(type),
        };
        codecs = detectCodecs(probe);
      } catch {
        if (stale()) return;
        setSwitching(null);
        setState({ kind: 'error', message: playbackMessages.unavailable });
        return;
      }

      let sessionId: string;
      let playlistUrl: string;
      let masterUrl: string;
      let originSec: number;
      try {
        const outcome = await requestSession(
          {
            mediaId: target.mediaId,
            resolution: options.resolution,
            startSec,
            codecs,
            replaceId,
            audio: audioRef.current,
            keepAudioFilters: keepAudioFiltersRef.current,
          },
          { targetVariant, hasConverted: targetPart.converted !== null },
        );
        if (stale()) {
          if (outcome.kind === 'ok') sendEnd(outcome.sessionId);
          return;
        }
        if (outcome.kind === 'use-converted') {
          void beginRef.current?.({
            ...options,
            variant: 'converted',
            notice: BROADCAST_FALLBACK_NOTICE,
          });
          return;
        }
        if (outcome.kind === 'error') {
          setSwitching(null);
          setState({ kind: 'error', message: messageFor(outcome.code) });
          return;
        }
        traced.trace.mark('streamerの応答');
        sessionId = outcome.sessionId;
        playlistUrl = outcome.playlistUrl;
        masterUrl = outcome.masterUrl;
        // Safariのそのままの再生は、映像の頭を0秒とする（hls.jsは早いほう、つまり音声の頭）。映像が遅れて始まる
        // セッションでは、その分だけ映像の0秒の位置を後ろにし、字幕とデータ放送の時刻もその分だけ前に寄せる
        const shift = engine === 'native' ? outcome.videoLeadSec : 0;
        originSec = outcome.originSec + shift;
        if (outcome.resolution !== null) {
          resolutionRef.current = outcome.resolution;
          setResolution(outcome.resolution);
        }
        const live = shift > 0 ? { ...outcome.live, mediaShiftSec: shift } : outcome.live;
        liveRef.current = live;
        setLive(live);
        if (outcome.audioFallback) {
          // 頼んだ副音声が始めた位置にはない。主音声で始めたので、選択も主音声に戻して案内する
          audioRef.current = DEFAULT_AUDIO;
          setAudio(DEFAULT_AUDIO);
          setAudioNotice(AUDIO_FALLBACK_NOTICE);
          if (audioNoticeTimerRef.current !== null) clearTimeout(audioNoticeTimerRef.current);
          audioNoticeTimerRef.current = setTimeout(() => {
            setAudioNotice(null);
          }, AUDIO_NOTICE_MS);
        }
      } catch {
        if (stale()) return;
        setSwitching(null);
        setState({ kind: 'error', message: playbackMessages.unavailable });
        return;
      }
      sessionRef.current = sessionId;
      originRef.current = originSec;
      setOriginSec(originSec);
      // 始め直したあとに、選び直した位置から始める（セッションの始まりとの差）
      const startOffset = Math.max(0, startSec - originSec);

      heartbeatRef.current = setInterval(() => {
        void fetch(`/api/playback/sessions/${sessionId}/touch`, { method: 'POST' })
          .then((response) => {
            // 始め直しで替わったあとに届いた、前のセッションの応答では止めない
            if (response.status === 404 && sessionRef.current === sessionId) {
              fail('再生が中断されました。もう一度再生してください。');
            }
          })
          .catch(() => undefined);
      }, HEARTBEAT_MS);

      try {
        video.preload = 'auto';
        // Safari（そのままの再生）はマスターのプレイリストを読む（理由はlib/player-attach.ts）。hls.jsは
        playlistUrlRef.current = engine === 'native' ? masterUrl : playlistUrl;
        if (engine === 'native') {
          // Safari：そのまま読ませる。プレイリストの終わりは分からないので、seekableの伸びで判定する
          playlistCompleteRef.current = null;
          attachNative(video, masterUrl, startOffset);
        } else {
          const hls = createHls(HlsClass, startOffset, {
            nearEnd: () => nearEndRef.current(),
            finish: () => {
              finishRef.current();
            },
            handleMediaFailure,
            reportError,
            fail,
            onLevelUpdated: (isLive) => {
              // 書き出しが終わるとENDLISTが付き、liveでなくなる
              playlistCompleteRef.current = !isLive;
              sync();
            },
            trace: () => traceRef.current?.trace,
          });
          hlsRef.current = hls;
          playlistCompleteRef.current = false;
          hls.loadSource(playlistUrl);
          hls.attachMedia(video);
        }
        // Safariのそのままの再生では、倍速のまま読み込むと0秒から進まない。再生が始まってから入れる（onPlaying）
        if (engine !== 'native') video.playbackRate = speedRef.current;
        setSwitching(null);
        setState({ kind: 'playing' });
        setControlsVisible(true);
        const arrivalNotice = variantChanged
          ? targetVariant === 'converted'
            ? SWITCHED_TO_CONVERTED_NOTICE
            : SWITCHED_TO_BROADCAST_NOTICE
          : options.afterNotice;
        if (arrivalNotice !== undefined) showBoundaryNotice(arrivalNotice);
        if (options.autoplay !== false) {
          await video.play().catch(() => {
            // 自動再生が許されなかった。操作部の再生ボタンで始められる
          });
        }
      } catch {
        setSwitching(null);
        fail(playbackMessages.unavailable);
      }
    },
    [
      timeline,
      teardown,
      showBoundaryNotice,
      wantedRef,
      fail,
      sync,
      handleMediaFailure,
      reportError,
      cmPrevRef,
      rateReadyRef,
      speedRef,
      engineRef,
      playlistUrlRef,
      setControlsVisible,
      videoRef,
      traceRef,
      sessionRef,
      partIndexRef,
      variantRef,
      resumeAtRef,
      lastPositionRef,
      audioRef,
      audioNoticeTimerRef,
      resolutionRef,
      liveRef,
      originRef,
      heartbeatRef,
      playlistCompleteRef,
      hlsRef,
      beginRef,
      nearEndRef,
      finishRef,
      setState,
      setSwitching,
      setPartIndex,
      setVariant,
      setAudio,
      setResolution,
      setLive,
      setAudioNotice,
      setOriginSec,
    ],
  );

  useEffect(() => {
    beginRef.current = begin;
  }, [begin, beginRef]);

  // 「再生する」を押す前にhls.jsを読み込んでおく（押してから読み込むと、その分だけ始まりが遅れる）
  useEffect(() => {
    void import('hls.js').catch(() => undefined);
  }, []);

  /** 「再生する」「続きから再生」：利用者の既定の解像度で、続きの位置（止まった位置。なければ先頭）から */
  const start = useCallback(() => {
    setResumeOffer(null);
    // 「もう一度再生する」：直前に映像・音声の失敗で止まった位置の近くからなら、少し先から始める（同じ位置は同じ失敗になる）
    const startSec =
      state.kind === 'error'
        ? retryStartSec(failureRef.current, resumeAtRef.current)
        : resumeAtRef.current;
    void begin({
      variant: wantedRef.current,
      resolution: resolutionRef.current,
      startSec,
      restart: false,
    });
  }, [begin, state.kind, failureRef, setResumeOffer, resumeAtRef, wantedRef, resolutionRef]);

  /** 「始めから」：続きの位置を使わず、先頭から。保存してある位置は、10秒以上見るまで残る */
  const startOver = useCallback(() => {
    resumeAtRef.current = 0;
    start();
  }, [start, resumeAtRef]);

  /**
   * 連続再生で移ってきたときだけ、開いた直後に押さなくても始める（series-playthrough.md §6.3）。
   * 移ってきたことのマーカー（lib/play-next.ts）は読んだら消すので、読み直し・戻るでは始めない。速さと音は引き継ぐ
   */
  const [arrival] = useState(() =>
    typeof window === 'undefined' ? null : peekPlayNext(programId),
  );
  const autoStartedRef = useRef(false);
  const { setSpeedTo } = catchup;
  useEffect(() => {
    clearPlayNext();
    if (arrival === null || autoStartedRef.current) return;
    autoStartedRef.current = true;
    const video = videoRef.current;
    if (video !== null) {
      if (arrival.muted !== undefined) video.muted = arrival.muted;
      if (arrival.volume !== undefined) video.volume = arrival.volume;
    }
    if (arrival.speed !== undefined) setSpeedTo(arrival.speed);
    setResumeOffer(null);
    void begin({
      variant: wantedRef.current,
      resolution: resolutionRef.current,
      startSec: resumeAtRef.current,
      restart: false,
      ...(resumeSec === null || scene ? {} : { afterNotice: CONTINUED_NOTICE }),
    });
  }, [
    scene,
    arrival,
    begin,
    setSpeedTo,
    setResumeOffer,
    videoRef,
    wantedRef,
    resolutionRef,
    resumeAtRef,
    resumeSec,
  ]);

  const videoEvents = useVideoEvents({
    session,
    catchup,
    position,
    controls,
    nearEnd,
    finishPlayback,
    handleMediaFailure,
    savePosition,
    stop,
    videoRef,
  });

  return {
    session,
    catchup,
    position,
    controls,
    playing,
    start,
    startOver,
    videoEvents,
    /** この回へ自動で移ってくるまでに、操作がないまま続けて移った回数（なければ0） */
    arrivedUnattended: arrival?.unattended ?? 0,
  };
}
