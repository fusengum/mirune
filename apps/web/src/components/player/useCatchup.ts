/**
 * 端に追いついたときの扱いと、再生の速さを管理する再生セッションのフック。
 *
 * - 再生が伸びに追いつくと、ブラウザは止まる。先が貯まるまで待ってから続ける
 * - Safariのそのままの再生は、`ended`で端を知らせ、倍速のまま端に着くと止まる。読み直し・等速への落とし込みで扱う
 *
 * 判定は`lib/player-catchup.ts`の関数が行い、このフックは状態と映像への反映を持つ。
 *
 * @see docs/design/playback.md §6
 * @module
 */

'use client';

import { type RefObject, useCallback, useRef, useState } from 'react';
import {
  CATCHUP_GAVE_UP_MESSAGE,
  type MotionMemory,
  THROTTLE_CHIP_MS,
  catchupGaveUp,
  catchupReady,
  decideGiveUp,
  decideThrottle,
  effectiveRate,
  isMoving,
  isStuck,
  shouldEnterCatchup,
  throttleAheadSec,
  trackMotion,
  trackPlayed,
  PLAYED_MIN_SEC,
} from '../../lib/player-catchup';
import { isNearEnd, isStalledAtEnd } from '../../lib/player-end';
import { STALL_CHECK_MS } from '../../lib/player-recovery';
import { reloadNative } from '../../lib/player-attach';
import { type Availability, type TimeRange, isComplete } from '../../lib/player-seek';
import type { Live } from '../../lib/player-types';

/** 端に追いついて待っている状態 */
export interface CatchupWait {
  /** 再生が端で止まった（stall）か、Safariが`ended`を出した（ended）か */
  kind: 'stall' | 'ended';
  /** 見られる範囲が最後に伸びた値と時刻 */
  availableSec: number;
  /** 最後に伸びを確かめた時刻（`Date.now()`のミリ秒） */
  at: number;
}

/** {@link useCatchup}の引数 */
interface Options {
  videoRef: RefObject<HTMLVideoElement | null>;
  sessionRef: RefObject<string | null>;
  pendingRef: RefObject<number | null>;
  originRef: RefObject<number>;
  liveRef: RefObject<Live | null>;
  /** 見られる範囲（録画の秒）を読む */
  readAvailability: () => Availability & { buffered: TimeRange[] };
  /** いまの録画の終わり（録画の秒） */
  partTotalOf: () => number;
  /** 見終わった・失敗の扱い（あとで決まる処理を最新のものとして呼ぶための参照） */
  finishRef: RefObject<() => void>;
  failRef: RefObject<(message: string) => void>;
  /** 端で待っていて、見られる範囲がSTALL_CHECK_MS伸びないとき（伸びが止まるたびに1回）。セグメントを作るプロセスが止まっていないか尋ねる */
  stalledRef: RefObject<() => void>;
}

/**
 * 端での待ち・等速への落とし込み・再生の速さを扱う。
 *
 * @param input 映像・セッションの参照と、見られる範囲を読む関数など
 * @returns 参照（待ち・動き・速さなど）、状態（`speed`・`throttled`・`throttleChip`）、操作関数
 */
export function useCatchup({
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
}: Options) {
  /** 再生のしかた（始めるたびに決める）。速さの入れ方がSafariのそのままの再生だけ違う */
  const engineRef = useRef<'native' | 'hls.js' | null>(null);
  /** いまのプレイリストのURL（Safariのそのままの再生で、追いついたあとに読み直す） */
  const playlistUrlRef = useRef<string | null>(null);
  /** 端に追いついて待っているか。先が貯まるまで待ち、貯まったら続ける */
  const catchupRef = useRef<CatchupWait | null>(null);
  /** 伸びの止まりを尋ねた待ち（その待ちの最後に伸びた時刻）。同じ止まりで何度も尋ねない */
  const stallCheckedAtRef = useRef<number | null>(null);
  /** 位置の動きの覚えと、位置が進まず止まっているか（読み込み中のラベルに足す） */
  const motionRef = useRef<MotionMemory | null>(null);
  const stuckRef = useRef(false);
  /** 始め・移動のあとに、再生で進んだ長さ（秒）。端での待ちは、再生が進んでから */
  const playedRef = useRef(0);
  /** 速さを映像に入れてよいか。Safariのそのままの再生は、再生が始まってから入れる（倍速のまま読み込むと始まらない） */
  const rateReadyRef = useRef(true);
  /** 端の近くで等速に落としているか */
  const throttledRef = useRef(false);
  /** 選んだ速さ（始め直しやイベントから最新を読む） */
  const speedRef = useRef(1);
  const [speed, setSpeed] = useState<number>(1);
  /** 端の近くで、選んだ速さでなく等速で再生しているか（案内を出す） */
  const [throttled, setThrottled] = useState(false);
  /** 等速に落としたことを知らせるチップ（操作部が隠れていても見える。数秒で消える） */
  const [throttleChip, setThrottleChip] = useState(false);
  const throttleChipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** いまの位置（録画の頭から）。映像がなければ0 */
  const positionNow = useCallback((): number => {
    const video = videoRef.current;
    return (
      originRef.current +
      (video !== null && Number.isFinite(video.currentTime) ? video.currentTime : 0)
    );
  }, [videoRef, originRef]);

  /** 始め直し・止めるときの後始末（待ち・動きの覚え・等速） */
  const resetCatchup = useCallback(() => {
    catchupRef.current = null;
    motionRef.current = null;
    stuckRef.current = false;
    playedRef.current = 0;
    throttledRef.current = false;
    setThrottled(false);
  }, []);

  /**
   * 追いつきの待ちから続ける。Safariのそのままの再生で`ended`になったあとは、`play()`や`currentTime`の
   * 入れ直しでは位置が進まないので、同じプレイリストを`src`に入れ直して位置へ戻す（iOS 18.6の挙動）。
   * 読み直したあとは、先が貯まるまで等速で続ける
   */
  const resumeFromCatchup = useCallback(
    (kind: 'stall' | 'ended', autoplay: boolean) => {
      const video = videoRef.current;
      catchupRef.current = null;
      motionRef.current = null;
      if (video === null) return;
      const offset = Math.max(0, positionNow() - originRef.current);
      const url = playlistUrlRef.current;
      if (kind === 'ended' && engineRef.current === 'native' && url !== null) {
        throttledRef.current = true;
        setThrottled(true);
        rateReadyRef.current = false;
        reloadNative(video, url, offset, autoplay);
        return;
      }
      if (kind === 'ended') video.currentTime = offset;
      if (autoplay) void video.play().catch(() => undefined);
    },
    [videoRef, originRef, positionNow],
  );

  /**
   * 端に追いついたことの見守り。変化があればtrueを返す。
   *  - Safariのそのままの再生：速さは再生が始まってから入れ、録画中の番組の端の近くでは等速に落とす
   *  - 位置が進まない止まりを見つける（読み込み中のラベルに足す）
   *  - 端で止まったら、先が貯まるまで待ってから続ける（少し進んでは止まるのを避ける）
   */
  const watchCatchup = useCallback((): boolean => {
    const video = videoRef.current;
    if (video === null || sessionRef.current === null) return false;
    const availability = readAvailability();
    const position = positionNow();
    const now = Date.now();
    let changed = false;

    if (engineRef.current === 'native' && rateReadyRef.current) {
      const next = decideThrottle({
        native: true,
        recording: liveRef.current?.recording === true,
        speed: speedRef.current,
        aheadSec: throttleAheadSec({
          recording: liveRef.current?.recording === true,
          readableSec: liveRef.current?.readableSec ?? null,
          positionSec: position,
          availableSec: availability.availableSec,
        }),
        throttled: throttledRef.current,
      });
      if (next !== throttledRef.current) {
        throttledRef.current = next;
        setThrottled(next);
        if (next && liveRef.current?.recording === true) {
          setThrottleChip(true);
          if (throttleChipTimerRef.current !== null) clearTimeout(throttleChipTimerRef.current);
          throttleChipTimerRef.current = setTimeout(() => {
            setThrottleChip(false);
          }, THROTTLE_CHIP_MS);
        }
        changed = true;
      }
      const rate = effectiveRate(speedRef.current, throttledRef.current);
      if (video.playbackRate !== rate) video.playbackRate = rate;
    }

    const waiting = catchupRef.current;
    const moving = isMoving({
      pending: pendingRef.current !== null,
      seeking: video.seeking,
      paused: video.paused,
      waiting: waiting !== null,
    });
    if (moving) playedRef.current = trackPlayed(playedRef.current, motionRef.current, position);
    motionRef.current = moving ? trackMotion(motionRef.current, position, now) : null;
    const stuck = isStuck(motionRef.current, now, moving);
    if (stuck !== stuckRef.current) {
      stuckRef.current = stuck;
      changed = true;
    }

    // 最後のセグメントまで読んだのに`ended`もエラーも来ず、読み込み済みの終わりの手前で待ちのまま止まったときは、
    // その録画の終わりとして扱う（次の録画へ進む／最後まで再生した）
    if (
      !video.ended &&
      !video.seeking &&
      pendingRef.current === null &&
      playedRef.current >= PLAYED_MIN_SEC &&
      (waiting !== null ||
        (!video.paused && (stuck || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA))) &&
      isStalledAtEnd({
        positionSec: position,
        bufferedEndSec: availability.buffered.reduce<number | null>(
          (end, range) => (end === null ? range.end : Math.max(end, range.end)),
          null,
        ),
        totalSec: availability.totalSec,
        playlistComplete: isComplete(availability),
        recording: liveRef.current?.recording === true,
      })
    ) {
      finishRef.current();
      return true;
    }

    if (waiting !== null) {
      if (availability.availableSec > waiting.availableSec) {
        catchupRef.current = { ...waiting, availableSec: availability.availableSec, at: now };
      }
      const lastGrowthAt = catchupRef.current?.at ?? waiting.at;
      if (now - lastGrowthAt >= STALL_CHECK_MS && stallCheckedAtRef.current !== lastGrowthAt) {
        stallCheckedAtRef.current = lastGrowthAt;
        stalledRef.current();
      }
      if (catchupReady(position, availability)) {
        resumeFromCatchup(waiting.kind, true);
        changed = true;
      } else if (catchupGaveUp(catchupRef.current?.at ?? waiting.at, now)) {
        // 伸びない。待ち続けない：端での止まりなら再生を続ける。`ended`は、番組の終わりの近くなら見終わったものとして、
        // そうでなければ見終わったことにせず（続きの位置が消える）、位置を保存してエラーにする
        const next = decideGiveUp({
          kind: waiting.kind,
          nearEnd: isNearEnd(position, partTotalOf(), liveRef.current?.recording === true),
        });
        if (next === 'finish') finishRef.current();
        else if (next === 'fail') failRef.current(CATCHUP_GAVE_UP_MESSAGE);
        else resumeFromCatchup('stall', true);
        changed = true;
      }
      return changed;
    }

    if (
      shouldEnterCatchup({
        pending: pendingRef.current !== null,
        paused: video.paused,
        seeking: video.seeking,
        ended: video.ended,
        playedSec: playedRef.current,
        starved: video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA,
        stuck,
        positionSec: position,
        availability,
      })
    ) {
      catchupRef.current = { kind: 'stall', availableSec: availability.availableSec, at: now };
      video.pause();
      changed = true;
    }
    return changed;
  }, [
    videoRef,
    sessionRef,
    pendingRef,
    liveRef,
    finishRef,
    failRef,
    stalledRef,
    readAvailability,
    positionNow,
    resumeFromCatchup,
    partTotalOf,
  ]);

  /** 選んだ速さを入れる。Safariのそのままの再生は、再生が始まる前には入れない（端の近くで等速に落としているときは見守りが入れる） */
  const setSpeedTo = useCallback(
    (value: number) => {
      setSpeed(value);
      speedRef.current = value;
      if (videoRef.current !== null && rateReadyRef.current) {
        videoRef.current.playbackRate = effectiveRate(value, throttledRef.current);
      }
    },
    [videoRef],
  );

  return {
    engineRef,
    playlistUrlRef,
    catchupRef,
    motionRef,
    playedRef,
    rateReadyRef,
    throttledRef,
    stuckRef,
    speedRef,
    speed,
    throttled,
    throttleChip,
    positionNow,
    resetCatchup,
    resumeFromCatchup,
    watchCatchup,
    setSpeedTo,
  };
}
