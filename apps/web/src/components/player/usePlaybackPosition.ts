/**
 * 再生位置の保留と移動、映像の状態の画面への反映を扱うフック。
 *
 * 再生用のファイルは頭から順に作られるので、まだできていない位置への移動は保留にし、できたら移動する
 * （判定は`lib/player-seek.ts`）。位置は、画面に出すもの・受け渡すものがタイムラインの秒。`pendingRef`と映像の
 * `currentTime`は録画の秒（映像の0秒は`originSec`だけずれる）。
 *
 * @see docs/design/split-recordings.md §4.2
 * @module
 */

'use client';

import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import type { Resolution } from '@mirune/shared/domain';
import type { AudioSelection } from '@mirune/shared/playback';
import { decideAutoplay, isUserPaused } from '../../lib/player-catchup';
import { shouldTrackPosition } from '../../lib/player-end';
import { partOf, rangesToLine, startPoint } from '../../lib/player-line';
import { type GrowthMemory, shouldTickCm, stepPending } from '../../lib/player-position';
import { type SessionWindow, decideSessionSeek } from '../../lib/player-seek';
import {
  PENDING_POLL_MS,
  type Progress,
  type Variant,
  initialProgress,
} from '../../lib/player-types';
import { type WatchTimeline, locate, moveBy, toLineSec } from '../../lib/watch-timeline';
import { GAP_SELECTED_NOTICE, LIVE_EDGE_NOTICE } from '../../lib/watch-messages';
import type { KeyFlash } from '../../lib/player-keys';
import { useCmSkip } from './useCmSkip';
import type { useCatchup } from './useCatchup';
import type { SessionState } from './useSessionState';

/** {@link usePlaybackPosition}の引数 */
interface Options {
  /** 再生する番組の時間軸（録画の分かれ方とCMの区間） */
  timeline: WatchTimeline;
  /** 再生セッションの状態 */
  session: SessionState;
  /** 端での待ち・再生の速さ */
  catchup: ReturnType<typeof useCatchup>;
  /** 再生する映像の要素 */
  videoRef: RefObject<HTMLVideoElement | null>;
  /** 映像の面 */
  stageRef: RefObject<HTMLElement | null>;
  /** キー操作の結果を画面に一時表示する */
  showKeyFlash: (flash: KeyFlash) => void;
  /** 「CMを自動でとばす」の初期値（ユーザーごと） */
  autoSkipCm: boolean;
  /** 再生中か */
  playing: boolean;
}

/**
 * 位置の保留・移動・再生の切り替えと、映像の状態の画面への反映を作る。
 *
 * @param input 番組の時間軸、再生セッションの状態、追いつきの扱い、映像・面の要素など
 * @returns 保留中の位置、画面に出す進み、位置の読み取り、CMの部品、始め直し・移動・再生の切り替えの操作
 */
export function usePlaybackPosition({
  timeline,
  session,
  catchup,
  videoRef,
  stageRef,
  showKeyFlash,
  autoSkipCm,
  playing,
}: Options) {
  const {
    partIndexRef,
    originRef,
    sessionRef,
    liveRef,
    lastPositionRef,
    pendingRef,
    beginRef,
    variant,
    wantedRef,
    showBoundaryNotice,
    resolutionRef,
    chosenResolutionRef,
    shiftSec,
    totalSec,
    lineOf,
    readAvailability,
  } = session;
  const { catchupRef, motionRef, stuckRef, watchCatchup, resumeFromCatchup } = catchup;
  const [pending, setPending] = useState<number | null>(null);
  const [progress, setProgress] = useState<Progress>(initialProgress);
  /** 保留に入る前に再生していたか（移動したら再生を続ける） */
  const resumeRef = useRef(false);
  const lastGrowthRef = useRef<GrowthMemory>({ availableSec: 0, at: 0 });
  /** タイムラインの秒へ移動する処理（CMの部品へ、最新のものを渡すための参照） */
  const seekToRef = useRef<(lineSec: number) => void>(() => undefined);

  /** 移動の保留を取り消す */
  const clearPending = useCallback(() => {
    pendingRef.current = null;
    setPending(null);
  }, [pendingRef]);

  /** いまの位置（タイムラインの秒）。待っている移動があればその位置 */
  const currentPosition = useCallback((): number => {
    const video = videoRef.current;
    if (pendingRef.current !== null) return lineOf(pendingRef.current);
    return lineOf(
      originRef.current +
        (video !== null && Number.isFinite(video.currentTime) ? video.currentTime : 0),
    );
  }, [lineOf, videoRef, pendingRef, originRef]);

  /** 画面に出している位置（タイムラインの秒）。待っている移動があればその位置 */
  const shownPositionSec = pending === null ? progress.positionSec : pending + shiftSec;

  /** 参照経由で最新の`seekTo`を呼ぶ（CMの部品に渡す関数を作り直さないため） */
  const stableSeekTo = useCallback((lineSec: number) => {
    seekToRef.current(lineSec);
  }, []);
  const cm = useCmSkip({
    timeline,
    variant,
    autoSkipCm,
    seekTo: stableSeekTo,
    stageRef,
    showKeyFlash,
    playing,
    currentPosition,
    shownPositionSec,
    totalSec,
  });
  const { tickCm, markCmSkipDone, cmPrevRef } = cm;

  /** 映像の状態を画面に反映する。保留中の移動があれば、できるようになったか見る */
  const sync = useCallback(() => {
    const video = videoRef.current;
    if (video === null) return;
    watchCatchup();
    const availability = readAvailability();
    const pendingSec = pendingRef.current;
    if (pendingSec !== null) {
      const step = stepPending(pendingSec, availability, lastGrowthRef.current, Date.now());
      lastGrowthRef.current = step.growth;
      if (step.decision.kind === 'now') {
        clearPending();
        video.currentTime = Math.max(0, step.decision.to - originRef.current);
        if (resumeRef.current) {
          void video.play().catch(() => undefined);
        }
      }
    }
    if (
      sessionRef.current !== null &&
      shouldTrackPosition({
        currentTime: video.currentTime,
        readyState: video.readyState,
        errored: video.error !== null,
      })
    ) {
      lastPositionRef.current = originRef.current + video.currentTime;
      // 再生が進んでいる間だけ、CMの区間の頭を越えたかを見る
      if (
        shouldTickCm({
          pendingBefore: pendingSec,
          pendingNow: pendingRef.current,
          seeking: video.seeking,
          paused: video.paused,
          currentTime: video.currentTime,
        })
      ) {
        tickCm(lineOf(originRef.current + video.currentTime));
      }
    }
    // 画面に出す位置はタイムラインの秒
    setProgress({
      positionSec: lineOf(
        originRef.current + (Number.isFinite(video.currentTime) ? video.currentTime : 0),
      ),
      availableSec: lineOf(availability.availableSec),
      buffered: rangesToLine(partOf(timeline, partIndexRef.current), availability.buffered),
      // 追いつきを待っている間は、こちらで止めているだけ。再生中のまま、読み込み中のラベルを出す
      paused: video.paused && catchupRef.current === null,
      muted: video.muted,
      volume: video.volume,
      stalled:
        catchupRef.current !== null ||
        (!video.paused &&
          (video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA || stuckRef.current)),
    });
  }, [
    videoRef,
    readAvailability,
    clearPending,
    lineOf,
    timeline,
    watchCatchup,
    catchupRef,
    stuckRef,
    tickCm,
    pendingRef,
    originRef,
    sessionRef,
    lastPositionRef,
    partIndexRef,
  ]);

  /** 同じ位置（タイムラインの秒）で、解像度・実体（放送画質／変換済み）・音声を替えて始め直す */
  const restartAt = useCallback(
    (
      startSec: number,
      change: {
        variant?: Variant;
        resolution?: Resolution;
        audio?: AudioSelection;
        notice: string;
        /** 始め直したあとに再生を続けるか。なければ、いまの状態から決める */
        autoplay?: boolean;
      },
    ) => {
      const video = videoRef.current;
      if (change.resolution !== undefined) chosenResolutionRef.current = change.resolution;
      void beginRef.current?.({
        variant: change.variant ?? wantedRef.current,
        resolution: change.resolution ?? chosenResolutionRef.current ?? resolutionRef.current,
        startSec,
        restart: true,
        notice: change.notice,
        autoplay:
          change.autoplay ??
          (video === null
            ? true
            : decideAutoplay({
                userPaused: isUserPaused({
                  paused: video.paused,
                  pending: pendingRef.current !== null,
                  waiting: catchupRef.current !== null,
                }),
                pending: pendingRef.current !== null,
                resumeAfterPending: resumeRef.current,
              })),
        ...(change.audio === undefined ? {} : { audio: change.audio }),
      });
    },
    [videoRef, beginRef, wantedRef, resolutionRef, chosenResolutionRef, pendingRef, catchupRef],
  );

  /** タイムラインの秒へ移動する。いまの録画の中ならセッションの範囲で判定し、ほかの録画ならその録画で始め直す */
  const seekTo = useCallback(
    (lineSec: number) => {
      const video = videoRef.current;
      if (video === null || !playing) return;
      const at = startPoint(timeline, lineSec);
      // 録画がない区間を選んだ（押した・離した）ときは、次の録画の頭から再生する
      if (locate(timeline, lineSec).kind === 'gap') showBoundaryNotice(GAP_SELECTED_NOTICE);
      // 移動したあとは、移った先からを「進んだ」とみなす（区間の中へ移っても自動でとばさない）。とばした区間の覚えも忘れる
      // （「スキップ」・自動でとばすときは、呼んだあとに覚え直す）
      cmPrevRef.current = null;
      markCmSkipDone(null);
      if (at.partIndex !== partIndexRef.current) {
        // ほかの録画（録画がない区間を選んだときは次の録画の頭）。その録画の実体で新しいセッションを始める
        clearPending();
        restartAt(toLineSec(timeline, at.partIndex, at.partSec), {
          notice: 'この位置の準備中です。',
        });
        return;
      }
      const targetSec = at.partSec;
      const window: SessionWindow = {
        originSec: originRef.current,
        readableSec: liveRef.current?.recording === true ? liveRef.current.readableSec : null,
      };
      const decision = decideSessionSeek(targetSec, readAvailability(), window);
      if (decision.atLiveEdge === true) showBoundaryNotice(LIVE_EDGE_NOTICE);
      // 続けて再生するか。保留を消す前に決める（保留に入るときに一時停止にしてあるので、消したあとの`paused`は当てにならない）。
      // 追いつきを待っている間も、こちらで止めているだけ
      const waiting = catchupRef.current !== null;
      const continuePlaying = decideAutoplay({
        userPaused: isUserPaused({
          paused: video.paused,
          pending: pendingRef.current !== null,
          waiting,
        }),
        pending: pendingRef.current !== null,
        resumeAfterPending: resumeRef.current,
      });
      catchupRef.current = null;
      motionRef.current = null;
      if (decision.kind === 'now') {
        clearPending();
        video.currentTime = Math.max(0, decision.to - originRef.current);
        if (continuePlaying && video.paused) void video.play().catch(() => undefined);
        return;
      }
      if (decision.kind === 'restart') {
        // 離れた位置、またはこのセッションの始まりより手前：その位置から変換し直す
        clearPending();
        restartAt(lineOf(decision.to), {
          notice: 'この位置の準備中です。',
          autoplay: continuePlaying,
        });
        return;
      }
      // まだできていない近い位置。いまの再生は止めて待ち、できたら移動して続ける。選び直したら最新の指定だけを生かす
      if (pendingRef.current === null) {
        resumeRef.current = continuePlaying;
        video.pause();
        lastGrowthRef.current = { availableSec: readAvailability().availableSec, at: Date.now() };
      }
      pendingRef.current = decision.to;
      setPending(decision.to);
    },
    [
      videoRef,
      playing,
      timeline,
      readAvailability,
      clearPending,
      restartAt,
      markCmSkipDone,
      showBoundaryNotice,
      lineOf,
      cmPrevRef,
      catchupRef,
      motionRef,
      partIndexRef,
      originRef,
      liveRef,
      pendingRef,
    ],
  );
  useEffect(() => {
    seekToRef.current = seekTo;
  }, [seekTo]);

  /** 現在位置から相対で移動する（秒。負は戻る） */
  const seekBy = useCallback(
    (deltaSec: number) => {
      // 録れている時間だけを数える（録画がない区間は数えない）
      seekTo(moveBy(timeline, currentPosition(), deltaSec));
    },
    [seekTo, timeline, currentPosition],
  );

  /** 再生と一時停止を切り替える */
  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (video === null || !playing) return;
    if (pendingRef.current !== null) {
      // 待っている間に押されたら、待つのをやめて、いまの位置から続ける
      clearPending();
    }
    const waiting = catchupRef.current;
    if (waiting !== null) {
      // 追いつきを待っている間に押されたのは、止める操作（読み込み中も再生中の見た目のため）。
      // `ended`のあとは、そのまま再生すると頭へ戻るので、プレイリストを読み直して位置で止める
      resumeFromCatchup(waiting.kind, false);
      video.pause();
      sync();
      return;
    }
    if (video.paused) void video.play().catch(() => undefined);
    else video.pause();
  }, [videoRef, playing, pendingRef, clearPending, resumeFromCatchup, sync, catchupRef]);

  // 再生中は、端に追いついていないか・位置が止まっていないかを定期的に見る（止まると`timeupdate`が来ない）
  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => {
      if (watchCatchup()) sync();
    }, PENDING_POLL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [playing, sync, watchCatchup]);

  // 保留中は、プレイリストが伸びたか定期的に見る
  useEffect(() => {
    if (pending === null) return;
    const timer = setInterval(sync, PENDING_POLL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [pending, sync]);

  return {
    pending,
    progress,
    setProgress,
    clearPending,
    currentPosition,
    shownPositionSec,
    cm,
    sync,
    restartAt,
    seekTo,
    seekBy,
    togglePlay,
  };
}
