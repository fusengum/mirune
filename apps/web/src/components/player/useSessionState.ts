/**
 * 再生セッションの状態のフック（再生画面）。
 *
 * いま再生している録画と映像、サーバーのセッション、始め直しをまたいで覚えておく値の置き場。始まり・作り直し・
 * 終わりの処理は`usePlaybackSession`、位置の保留と移動は`usePlaybackPosition`が持つ。位置は、録画の秒
 * （いまの録画の頭から）とタイムラインの秒（タイムラインの頭から）を取り違えない（録画の秒 = タイムラインの秒 − `shiftSec`）。
 *
 * @see docs/design/split-recordings.md
 * @module
 */

'use client';

import type Hls from 'hls.js';
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import type { Resolution } from '@mirune/shared/domain';
import { type AudioSelection, DEFAULT_AUDIO } from '@mirune/shared/playback';
import { type PlayTrace } from '../../lib/play-trace';
import { type TimeRange, rangesEnd, rangesToList } from '../../lib/player-seek';
import { partEndSec, partOf, partShiftSec, startPoint } from '../../lib/player-line';
import {
  BOUNDARY_NOTICE_MS,
  type BeginOptions,
  type Live,
  type State,
  type Variant,
} from '../../lib/player-types';
import { type WatchTimeline, effectiveVariant, toLineSec } from '../../lib/watch-timeline';

/** {@link useSessionState}の引数 */
interface Options {
  /** 再生する番組の時間軸（録画の分かれ方とCMの区間） */
  timeline: WatchTimeline;
  /** 再生する映像の要素 */
  videoRef: RefObject<HTMLVideoElement | null>;
  /** 最初に再生する方 */
  initialVariant: Variant;
  /** 続きから始める位置（タイムラインの秒）。続きがなければnull */
  resumeSec: number | null;
  /** 字幕を出す設定（ユーザーごと。始めの値） */
  captionsOn: boolean;
}

/**
 * 再生セッションの状態（参照と画面の状態）を作る。
 *
 * @param input 時間軸、映像の要素、最初に再生する映像・続きの位置・字幕の設定
 * @returns 録画・映像・セッション・位置・案内などの参照と状態、録画の秒とタイムラインの秒を変換する関数
 */
export function useSessionState({
  timeline,
  videoRef,
  initialVariant,
  resumeSec,
  captionsOn: initialCaptionsOn,
}: Options) {
  // 始める録画と、その録画の秒（続きの位置はタイムラインの秒で受け取る）
  const [initialStart] = useState(() => startPoint(timeline, resumeSec ?? 0));
  /** いま再生している録画（タイムラインの何番目か）。セッションは録画ごと */
  const [partIndex, setPartIndex] = useState(initialStart.partIndex);
  const partIndexRef = useRef(initialStart.partIndex);
  const part = partOf(timeline, partIndex);
  const [variant, setVariant] = useState<Variant>(
    () =>
      effectiveVariant(partOf(timeline, initialStart.partIndex), initialVariant) ?? initialVariant,
  );
  const variantRef = useRef<Variant>(variant);
  /**
   * 番組全体の「再生する映像」の希望（録画ごとの実際の映像はvariant。希望の実体がない録画はもう一方で再生する。
   * split-recordings.md §6.1）。録画をまたぐ切り替えと、始め直しの既定はこちらを使う
   */
  const wantedRef = useRef<Variant>(initialVariant);
  /** タイムラインの全長（シークバーの全長。ブラウザが報告する長さは使わない） */
  const totalSec = Math.max(1, timeline.totalSec);
  /** いまの録画の録画の秒をタイムラインの秒に直すための差（タイムラインの秒 = 録画の秒 + shiftSec） */
  const shiftSec = partShiftSec(part);
  /** 録画の秒をタイムラインの秒にする（いま再生している録画。描画の外から使う） */
  const lineOf = useCallback(
    (recordSec: number): number => toLineSec(timeline, partIndexRef.current, recordSec),
    [timeline],
  );
  /** いま再生している録画の終わり（録画の秒） */
  const partTotalOf = useCallback((): number => {
    return partEndSec(partOf(timeline, partIndexRef.current));
  }, [timeline]);
  /** いま再生している録画の、指定した映像の実体の番号 */
  const mediaIdOf = useCallback(
    (kind: Variant): number | undefined => partOf(timeline, partIndexRef.current)[kind]?.mediaId,
    [timeline],
  );

  /** 送っている音声（始め直しでも引き継ぐ） */
  const audioRef = useRef<AudioSelection>(DEFAULT_AUDIO);
  const sessionRef = useRef<string | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  /** hls.jsがプレイリストの終わり（ENDLIST）を見たか。ネイティブ再生では分からないのでnull */
  const playlistCompleteRef = useRef<boolean | null>(null);
  /** 映像の失敗から立て直しを試みた時刻。短い間に2度目なら諦める */
  const recoveredAtRef = useRef<number | null>(null);
  const heartbeatRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pauseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 待っている移動の先（録画の秒）。まだできていない近い位置を選んだとき */
  const pendingRef = useRef<number | null>(null);
  /** セッションの映像の0秒が、いまの録画の頭から何秒の位置か（録画の秒） */
  const originRef = useRef(0);
  const resolutionRef = useRef<Resolution | null>(null);
  /** 利用者が選んだ解像度。録画をまたいで映像の種類が変わっても、選んだ値のまま依頼する（サーバーが選べる値に丸める。split-recordings.md §6.1） */
  const chosenResolutionRef = useRef<Resolution | null>(null);
  const liveRef = useRef<Live | null>(null);
  /** 失敗や中断のあと、「もう一度再生する」で続ける位置（タイムラインの秒） */
  const resumeAtRef = useRef(resumeSec ?? 0);
  /**
   * 止まる前の位置（いまの録画の秒）。エラーで映像が空になる（currentTimeが0に戻る）前の値を覚えておき、
   * 続きの位置の保存と「もう一度再生する」に使う
   */
  const lastPositionRef = useRef(initialStart.partSec);
  /** 開始・切り替えの計測（開発者向け。コンソールにだけ出す） */
  const traceRef = useRef<{ kind: string; trace: PlayTrace } | null>(null);
  /** 始め直し（放送画質が読めなくなったときの切り替え、位置をずらした作り直し）で、最新のbeginを呼ぶための参照 */
  const beginRef = useRef<((options: BeginOptions) => Promise<void>) | null>(null);
  /** 終わりの近くか、再生の終わりとして扱う処理（映像のエラーの処理から、最新のものを呼ぶための参照） */
  const nearEndRef = useRef<() => boolean>(() => false);
  const finishRef = useRef<() => void>(() => undefined);
  const failRef = useRef<(message: string) => void>(() => undefined);

  /** セッションの映像の0秒の位置（originRefのコピー。描画に使う） */
  const [originSec, setOriginSec] = useState(0);
  const [resolution, setResolution] = useState<Resolution | null>(null);
  const [audio, setAudio] = useState<AudioSelection>(DEFAULT_AUDIO);
  /** 音声についての一時的な案内（副音声がなく主音声で始めたとき） */
  const [audioNotice, setAudioNotice] = useState<string | null>(null);
  const audioNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 字幕を出す設定はユーザーごとに覚える（ページが渡す）
  const [captionsOn, setCaptionsOn] = useState(initialCaptionsOn);
  const [live, setLive] = useState<Live | null>(null);
  /** 始め直している間に出す案内（解像度の切り替え、離れた位置への移動） */
  const [switching, setSwitching] = useState<string | null>(null);
  /** 開いた直後の「続きから再生／始めから」の選択。再生を始めたら閉じる */
  const [resumeOffer, setResumeOffer] = useState<number | null>(resumeSec);
  const [state, setState] = useState<State>({ kind: 'idle' });
  /** 録画の境目の案内（3秒。録画がない区間をとばした、映像の種類が変わった、など） */
  const [boundaryNotice, setBoundaryNotice] = useState<string | null>(null);
  const boundaryNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showBoundaryNotice = useCallback((text: string) => {
    setBoundaryNotice(text);
    if (boundaryNoticeTimerRef.current !== null) clearTimeout(boundaryNoticeTimerRef.current);
    boundaryNoticeTimerRef.current = setTimeout(() => {
      setBoundaryNotice(null);
    }, BOUNDARY_NOTICE_MS);
  }, []);

  useEffect(
    () => () => {
      if (audioNoticeTimerRef.current !== null) clearTimeout(audioNoticeTimerRef.current);
      if (boundaryNoticeTimerRef.current !== null) clearTimeout(boundaryNoticeTimerRef.current);
    },
    [],
  );

  /**
   * いまの録画の見られる範囲（できあがった分。録画の秒）。hls.jsもネイティブもseekableで判定し、読み込み済みの
   * 分も数える。ほかの録画の範囲は含まない
   */
  const readAvailability = useCallback(() => {
    const partTotalSec = partTotalOf();
    const video = videoRef.current;
    if (video === null) {
      return { totalSec: partTotalSec, availableSec: 0, complete: undefined, buffered: [] };
    }
    // 映像の時間軸は0から。録画の頭からの位置に直す（途中から始めたセッションはoriginSecずれる）
    const origin = originRef.current;
    const shift = (list: TimeRange[]): TimeRange[] =>
      list.map((range) => ({ start: range.start + origin, end: range.end + origin }));
    const buffered = shift(rangesToList(video.buffered));
    const availableSec = Math.max(
      rangesEnd(shift(rangesToList(video.seekable)), partTotalSec),
      rangesEnd(buffered, partTotalSec),
    );
    return {
      totalSec: partTotalSec,
      availableSec,
      complete: playlistCompleteRef.current ?? undefined,
      buffered,
    };
  }, [partTotalOf, videoRef]);

  return {
    initialStart,
    partIndex,
    setPartIndex,
    partIndexRef,
    part,
    variant,
    setVariant,
    variantRef,
    wantedRef,
    totalSec,
    shiftSec,
    lineOf,
    partTotalOf,
    mediaIdOf,
    readAvailability,
    audioRef,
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
    originSec,
    setOriginSec,
    resolution,
    setResolution,
    audio,
    setAudio,
    audioNotice,
    setAudioNotice,
    audioNoticeTimerRef,
    captionsOn,
    setCaptionsOn,
    live,
    setLive,
    switching,
    setSwitching,
    resumeOffer,
    setResumeOffer,
    state,
    setState,
    boundaryNotice,
    showBoundaryNotice,
  };
}

/** {@link useSessionState}が返す再生セッションの状態 */
export type SessionState = ReturnType<typeof useSessionState>;
