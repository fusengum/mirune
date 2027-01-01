/**
 * CMの「スキップ」・自動でとばす・チャプター送りを扱う再生画面のフック。
 *
 * 判定は`lib/player-cm.ts`・`lib/player-chapters.ts`の関数が行う。位置はすべてタイムラインの秒で、移動そのもの
 * （`seekTo`）はPlayerが持つので、受け取って呼ぶ。
 *
 * @see docs/design/cm-detection.md §4.21
 * @module
 */

'use client';

import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  chapterPoints,
  nextChapterSec,
  previousChapterSec,
  skippedSegmentFor,
} from '../../lib/player-chapters';
import {
  decideAutoSkip,
  keepSkipDone,
  skipButtonSegment,
  skipTargetSec,
} from '../../lib/player-cm';
import type { KeyFlash } from '../../lib/player-keys';
import type { Variant } from '../../lib/player-types';
import { type WatchTimeline, timelineCmSegments } from '../../lib/watch-timeline';
import { CM_AUTO_SKIP_SAVE_FAILED } from '../../lib/watch-messages';

/** {@link useCmSkip}の引数 */
interface Options {
  /** 再生する番組の時間軸（録画の分かれ方とCMの区間） */
  timeline: WatchTimeline;
  /** 再生している映像の種類 */
  variant: Variant;
  /** 利用者の「CMを自動でとばす」（人ごと、既定オフ） */
  autoSkipCm: boolean;
  /** タイムラインの秒へ移動する（Player。あとで決まるので、最新のものを呼ぶ形で渡す） */
  seekTo: (lineSec: number) => void;
  /** 映像の面（知らせの「戻る」のあと、キーボード操作を続けられるようフォーカスを戻す） */
  stageRef: RefObject<HTMLElement | null>;
  /** キー操作の結果を画面に一時表示する */
  showKeyFlash: (flash: KeyFlash) => void;
  /** 再生中か */
  playing: boolean;
  /** いまの位置（タイムラインの秒。待っている移動があればその位置） */
  currentPosition: () => number;
  /** 画面に出している位置（タイムラインの秒。待っている移動があればその位置） */
  shownPositionSec: number;
  /** 番組全体の長さ（タイムラインの秒） */
  totalSec: number;
}

/**
 * CMのスキップ・自動でとばす・チャプター送りの状態と操作を作る。
 *
 * 「CMを自動でとばす」の切り替えは`PUT /api/me/auto-skip-cm`で保存し、失敗したら元に戻す。
 *
 * @param input 番組の時間軸、映像の種類、移動・位置の読み取りなど
 * @returns CMの区間、知らせ、「スキップ」を出す区間の番号、自動でとばす・チャプターの操作、再生位置を受ける`tickCm`など
 */
export function useCmSkip({
  timeline,
  variant,
  autoSkipCm,
  seekTo,
  stageRef,
  showKeyFlash,
  playing,
  currentPosition,
  shownPositionSec,
  totalSec,
}: Options) {
  /** 再生している映像のCMの区間（タイムラインの秒）。区間がなければ空 */
  const cmSegments = useMemo(() => timelineCmSegments(timeline, variant), [timeline, variant]);
  const cmSegmentsRef = useRef(cmSegments);
  const [autoSkip, setAutoSkip] = useState(autoSkipCm);
  const autoSkipRef = useRef(autoSkipCm);
  /** 直前に見た再生位置（自動でとばすかの判定用）。移動・始め直しのあとはnull。先頭から始めたときはCM_PREV_AT_START_SEC */
  const cmPrevRef = useRef<number | null>(null);
  /** いまとばした区間の番号（移った先がずれても、同じ区間で「スキップ」を出し直さない） */
  const [cmSkipDone, setCmSkipDone] = useState<number | null>(null);
  const cmSkipDoneRef = useRef<number | null>(null);
  /** 「戻る」を押した区間の頭。その再生の間は自動でとばさない */
  const cmSuppressedRef = useRef<number[]>([]);
  /** 自動でとばしたときの知らせ（とばした区間の頭）。keyは出し直しのため */
  const [cmNotice, setCmNotice] = useState<{ startSec: number; key: number } | null>(null);
  /** 再生位置を受けたときの処理（最新の状態を見るため、描画のたびに入れ替える） */
  const cmTickRef = useRef<(positionSec: number) => void>(() => undefined);
  useEffect(() => {
    cmSegmentsRef.current = cmSegments;
    autoSkipRef.current = autoSkip;
  });

  /** とばした区間の番号を覚える（`null`で忘れる） */
  const markCmSkipDone = useCallback((index: number | null) => {
    cmSkipDoneRef.current = index;
    setCmSkipDone(index);
  }, []);

  /** 区間をとばす（終わりの0.5秒手前へ）。とばした区間を覚え、移った先で「スキップ」を出し直さない */
  const skipCmSegment = useCallback(
    (index: number) => {
      const segment = cmSegmentsRef.current[index];
      if (segment === undefined) return;
      seekTo(skipTargetSec(segment));
      markCmSkipDone(index);
    },
    [seekTo, markCmSkipDone],
  );

  const handleCmTick = (positionSec: number) => {
    const segments = cmSegmentsRef.current;
    if (segments.length === 0) return;
    const prevSec = cmPrevRef.current;
    cmPrevRef.current = positionSec;
    const done = keepSkipDone(segments, positionSec, cmSkipDoneRef.current);
    if (done !== cmSkipDoneRef.current) markCmSkipDone(done);
    const decision = decideAutoSkip({
      enabled: autoSkipRef.current,
      segments,
      prevSec,
      nowSec: positionSec,
      suppressedStarts: cmSuppressedRef.current,
    });
    if (decision === null) return;
    const segment = segments[decision.index];
    if (segment === undefined) return;
    skipCmSegment(decision.index);
    setCmNotice({ startSec: segment.startSec, key: Date.now() });
  };
  useEffect(() => {
    cmTickRef.current = handleCmTick;
  });
  /** 再生位置（タイムラインの秒）を受けたとき。自動でとばすかを見る */
  const tickCm = useCallback((positionSec: number) => {
    cmTickRef.current(positionSec);
  }, []);

  /**
   * 「スキップ」を押したときに、区間をとばす。
   *
   * @param index とばす区間の番号
   */
  const onSkipCm = (index: number) => {
    setCmNotice(null);
    skipCmSegment(index);
  };

  /** 知らせの「戻る」：とばした区間の頭へ戻り、その再生の間はその区間を自動でとばさない */
  const backToCm = () => {
    if (cmNotice === null) return;
    cmSuppressedRef.current = [...cmSuppressedRef.current, cmNotice.startSec];
    setCmNotice(null);
    seekTo(cmNotice.startSec);
    // 知らせが消えてフォーカスの行き先がなくなるので、映像の面に戻す（キーボード操作を続けられる）
    stageRef.current?.focus();
  };

  /** 知らせを消す */
  const expireCmNotice = useCallback(() => {
    setCmNotice(null);
  }, []);

  /** 「CMを自動でとばす」を切り替えて保存する（人ごと）。保存できなければ元に戻して知らせる */
  const toggleAutoSkip = useCallback(() => {
    const next = !autoSkipRef.current;
    autoSkipRef.current = next;
    setAutoSkip(next);
    const revert = () => {
      autoSkipRef.current = !next;
      setAutoSkip(!next);
      showKeyFlash({ side: 'center', text: CM_AUTO_SKIP_SAVE_FAILED });
    };
    void fetch('/api/me/auto-skip-cm', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ autoSkipCm: next }),
    })
      .then((response) => {
        if (!response.ok) revert();
      })
      .catch(revert);
  }, [showKeyFlash]);
  const autoSkipControl =
    cmSegments.length === 0 ? null : { enabled: autoSkip, onToggle: toggleAutoSkip };

  // 区切りは番組の頭とCMの区間の頭・終わり、録画が分かれた番組は2つ目以降の録画の頭。
  // 「CMを自動でとばす」がオンなら、CMの頭では止まらない
  const chapters = chapterPoints(cmSegments, totalSec, {
    skipCmStarts: autoSkip,
    partStarts: timeline.parts.slice(1).map((part) => part.startSec),
  });
  /**
   * チャプターの区切りへ移る。CMの終わりへ移ったときは、「スキップ」と同じくその区間をとばしたと覚える。
   *
   * @param targetSec 移る位置（タイムラインの秒）。区切りがなければ`null`で、何もしない
   */
  const moveToChapter = (targetSec: number | null) => {
    if (targetSec === null) return;
    setCmNotice(null);
    seekTo(targetSec);
    const skipped = skippedSegmentFor(cmSegmentsRef.current, targetSec);
    if (skipped !== null) markCmSkipDone(skipped);
  };
  const hasChapters = chapters.length > 0;
  const chapterControl = !hasChapters
    ? null
    : {
        onPrevious: () => {
          moveToChapter(previousChapterSec(chapters, currentPosition()));
        },
        onNext: () => {
          moveToChapter(nextChapterSec(chapters, currentPosition()));
        },
        hasNext: nextChapterSec(chapters, shownPositionSec) !== null,
      };

  // 「スキップ」を出す区間（待っている移動があれば、その位置で見る）
  const cmSkipIndex = playing ? skipButtonSegment(cmSegments, shownPositionSec, cmSkipDone) : null;

  return {
    cmSegments,
    cmPrevRef,
    cmNotice,
    cmSkipIndex,
    autoSkipControl,
    chapterControl,
    markCmSkipDone,
    tickCm,
    onSkipCm,
    backToCm,
    expireCmNotice,
  };
}
