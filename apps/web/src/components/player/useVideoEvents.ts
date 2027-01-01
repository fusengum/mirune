/**
 * `<video>`の`on...`の処理のフック（再生画面）。
 *
 * 映像の状態を画面に反映する（`sync`）ほか、失敗・一時停止・再生の始まり・端での`ended`を扱う。
 *
 * @see docs/design/playback.md §6
 * @module
 */

'use client';

import { type RefObject, type SyntheticEvent, useCallback, useEffect } from 'react';
import { classifyEnded } from '../../lib/player-catchup';
import { formatTrace } from '../../lib/play-trace';
import { shouldEndWhenHidden } from '../../lib/player-end';
import { LONG_PAUSE_MS } from '../../lib/player-types';
import { resourceTimings } from '../../lib/player-timing';
import type { useCatchup } from './useCatchup';
import type { useControls } from './useControls';
import type { useMediaRecovery } from './useMediaRecovery';
import type { usePlaybackPosition } from './usePlaybackPosition';
import type { usePositionSave } from './usePositionSave';
import type { SessionState } from './useSessionState';

/** {@link useVideoEvents}の引数 */
interface Options {
  /** 再生セッションの状態 */
  session: SessionState;
  /** 端での待ち・再生の速さ */
  catchup: ReturnType<typeof useCatchup>;
  /** 位置の保留と移動 */
  position: ReturnType<typeof usePlaybackPosition>;
  /** 操作部の出し入れ */
  controls: ReturnType<typeof useControls>;
  /** 終わりの近くか（録画中の番組は除く） */
  nearEnd: () => boolean;
  /** 最後まで再生したものとして終える */
  finishPlayback: () => void;
  /** 映像・音声の致命的な失敗の扱い */
  handleMediaFailure: ReturnType<typeof useMediaRecovery>['handleMediaFailure'];
  /** 続きの位置を保存する */
  savePosition: ReturnType<typeof usePositionSave>['savePosition'];
  /** サーバーの再生を終える */
  stop: () => void;
  /** 再生する映像の要素 */
  videoRef: RefObject<HTMLVideoElement | null>;
}

/**
 * `<video>`のイベントの処理を作る。
 *
 * @param input 再生セッション・追いつき・位置・操作部の状態と、終わり・失敗・保存・停止の関数
 * @returns `<video>`のon...に渡すハンドラーの一式
 */
export function useVideoEvents({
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
}: Options) {
  const { sessionRef, hlsRef, pauseTimerRef, resumeAtRef, liveRef, traceRef, setState } = session;
  const { catchupRef, playedRef, rateReadyRef, positionNow } = catchup;
  const { sync, currentPosition } = position;
  const { reveal } = controls;
  const { readAvailability } = session;

  const onError = useCallback(
    (event: SyntheticEvent<HTMLVideoElement>) => {
      if (sessionRef.current === null) return;
      // 終わりの近くのエラーは、最後のセグメントの復号に失敗してendedが来なかったもの。見終わったものとして扱う
      if (nearEnd()) {
        console.info('終わりの近くのエラーを、再生の終わりとして扱う', event.currentTarget.error);
        finishPlayback();
        return;
      }
      // 映像の失敗（壊れたフレームなど）でブラウザは黙って止まる。hls.jsなら1度だけ立て直し、だめなら位置を
      // ずらして作り直し、それでも続けば知らせる
      const mediaError = event.currentTarget.error;
      handleMediaFailure({
        source: 'video',
        type: 'video',
        details: `code${mediaError?.code ?? 0}`,
        message: mediaError?.message,
        recoverable: hlsRef.current !== null,
      });
    },
    [sessionRef, nearEnd, finishPlayback, handleMediaFailure, hlsRef],
  );

  /** サーバーの再生を終えて、止まった位置から「再生する」で始め直せる状態にする */
  const park = useCallback(
    (notice?: string) => {
      resumeAtRef.current = currentPosition();
      stop();
      setState(notice === undefined ? { kind: 'idle' } : { kind: 'idle', notice });
    },
    [resumeAtRef, currentPosition, stop, setState],
  );

  const onPause = useCallback(() => {
    if (pauseTimerRef.current !== null) clearTimeout(pauseTimerRef.current);
    pauseTimerRef.current = null;
    savePosition();
    sync();
    // 隠れたあとに止まった（iPhoneでアプリを閉じた・切り替えた）なら、その場で終える
    if (
      shouldEndWhenHidden({
        hidden: document.visibilityState === 'hidden',
        paused: true,
        active: sessionRef.current !== null,
      })
    ) {
      park();
      return;
    }
    pauseTimerRef.current = setTimeout(() => {
      park('一時停止が長く続いたため、再生を停止しました。');
    }, LONG_PAUSE_MS);
  }, [pauseTimerRef, savePosition, sync, sessionRef, park]);

  // 止まったあとに隠れた（一時停止してから、アプリやタブを離れた）ときも、その場で終える
  useEffect(() => {
    const onVisibility = () => {
      const video = videoRef.current;
      if (
        video !== null &&
        shouldEndWhenHidden({
          hidden: document.visibilityState === 'hidden',
          paused: video.paused,
          active: sessionRef.current !== null,
        })
      ) {
        if (pauseTimerRef.current !== null) clearTimeout(pauseTimerRef.current);
        pauseTimerRef.current = null;
        park();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [videoRef, sessionRef, pauseTimerRef, park]);

  const onPlay = useCallback(() => {
    if (pauseTimerRef.current !== null) clearTimeout(pauseTimerRef.current);
    pauseTimerRef.current = null;
    sync();
    // 再生が続けば数秒で隠す
    reveal();
  }, [pauseTimerRef, sync, reveal]);

  const onSeeking = useCallback(() => {
    // 移動のあとは、再生が進むまで端での待ちに入らない
    playedRef.current = 0;
    sync();
  }, [playedRef, sync]);

  const onPlaying = useCallback(() => {
    // 速さは、再生が始まってから入れる（見守りが入れる）
    rateReadyRef.current = true;
    const traced = traceRef.current;
    if (traced !== null && !traced.trace.done) {
      traced.trace.mark('再生');
      traced.trace.finish();
      console.info(
        formatTrace(traced.kind, traced.trace.summary(), traced.trace.notes()),
        // 各ファイルの要求の開始・応答の開始・終わり（操作からのミリ秒）。遅れが要求の前（hls.jsの判断）か、
        // 応答（サーバー・経路）かを見分ける
        resourceTimings(traced.trace.startedAt),
      );
    }
    sync();
  }, [rateReadyRef, traceRef, sync]);

  /** Safariが端で`ended`を出した。見終わったのではなければ、追いついたものとして待つ */
  const onEnded = useCallback(() => {
    const recording = liveRef.current?.recording === true;
    const kind = classifyEnded({
      positionSec: positionNow(),
      availability: readAvailability(),
      recording,
    });
    if (kind === 'finished') {
      finishPlayback();
      return;
    }
    savePosition();
    catchupRef.current = {
      kind: 'ended',
      availableSec: readAvailability().availableSec,
      at: Date.now(),
    };
    sync();
  }, [liveRef, positionNow, readAvailability, finishPlayback, savePosition, sync, catchupRef]);

  return {
    onError,
    onPause,
    onPlay,
    onTimeUpdate: sync,
    onProgress: sync,
    onDurationChange: sync,
    onLoadedMetadata: sync,
    onSeeking,
    onSeeked: sync,
    onWaiting: sync,
    onPlaying,
    onCanPlay: sync,
    onVolumeChange: sync,
    onEnded,
  };
}
