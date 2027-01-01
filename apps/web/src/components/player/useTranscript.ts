/**
 * 音声の文字起こしを再生位置に合わせて出すフック（再生画面）。
 *
 * `GET /api/programs/{id}/transcript`の行を読む。
 *
 * @see docs/design/playback.md §11.8
 * @module
 */

'use client';

import { type RefObject, useEffect, useState } from 'react';
import { type TranscriptLine, transcriptTextAt } from '../../lib/transcript-lines';
import type { Variant } from '../../lib/player-types';

/** 表示を始めたときの1文を出しておく長さ */
const NOTICE_MS = 6_000;

/**
 * 文字起こしを再生位置に合わせて選ぶ。
 *
 * 表示している間だけ行を読み（映像の種類ごとに1回）、映像の時刻が動くたびに、いまの位置（タイムラインの秒）の行を選ぶ。
 * 表示を始めたときは、誤りがありうる旨の1文を少しの間出す。
 *
 * @param input 映像の要素、番組のid、映像の種類、表示するか、位置の読み取り
 * @returns 出す文字（なければ`null`）と、誤りがありうる旨の1文を出すか
 */
export function useTranscript({
  videoRef,
  programId,
  variant,
  enabled,
  currentPosition,
}: {
  /** 再生する映像の要素 */
  videoRef: RefObject<HTMLVideoElement | null>;
  /** 番組のid */
  programId: number;
  /** 再生している映像の種類 */
  variant: Variant;
  /** 文字起こしを出すか（字幕の表示がオンで、放送の字幕がなく、文字起こしがあり、再生中） */
  enabled: boolean;
  /** いまの位置（タイムラインの秒） */
  currentPosition: () => number;
}): { text: string | null; notice: boolean } {
  const [loaded, setLoaded] = useState<{ variant: Variant; lines: TranscriptLine[] } | null>(null);
  const [text, setText] = useState<string | null>(null);
  // 表示を始めたら（enabledがtrueに変わったら）1文を出し、少しの間で消す。描画の中で状態を合わせる（Reactの推奨の形）
  const [prevEnabled, setPrevEnabled] = useState(enabled);
  const [notice, setNotice] = useState(enabled);
  if (enabled !== prevEnabled) {
    setPrevEnabled(enabled);
    setNotice(enabled);
  }

  useEffect(() => {
    if (!enabled || loaded?.variant === variant) return;
    const abort = new AbortController();
    fetch(`/api/programs/${programId}/transcript?variant=${variant}`, { signal: abort.signal })
      .then((response) => (response.ok ? response.json() : null))
      .then((body: { lines: TranscriptLine[] } | null) => {
        if (body !== null) setLoaded({ variant, lines: body.lines });
      })
      .catch(() => {
        // 読めなかった（中断を含む）。表示を切り替え直したときに読み直す
      });
    return () => {
      abort.abort();
    };
  }, [enabled, programId, variant, loaded?.variant]);

  const lines = enabled && loaded !== null ? loaded.lines : null;
  useEffect(() => {
    const video = videoRef.current;
    if (lines === null || video === null) return;
    const update = () => {
      setText(transcriptTextAt(lines, currentPosition()));
    };
    update();
    video.addEventListener('timeupdate', update);
    video.addEventListener('seeked', update);
    return () => {
      video.removeEventListener('timeupdate', update);
      video.removeEventListener('seeked', update);
    };
  }, [lines, videoRef, currentPosition]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => {
      setNotice(false);
    }, NOTICE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [notice]);

  return { text: lines === null ? null : text, notice };
}
