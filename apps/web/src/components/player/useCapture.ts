/**
 * 再生画面のキャプチャのフック（`useCapture`）。
 *
 * 押した時刻の位置（録画の秒とタイムラインの秒）と、字幕を表示していればその時刻の字幕の絵を
 * `POST /api/captures`へ送る。1枚を元の映像から取り出すのはサーバー（streamer）。
 * 再生は止めない。終わったら知らせを5秒出す（ポインタが載っている間・フォーカスがある間は消さない）。
 *
 * @see docs/design/capture.md §2、§4、§7.1
 * @module
 */

'use client';

import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { type CaptureNotice, captureNoticeOf } from '../../lib/capture-player';

/** 知らせを出す時間（ミリ秒） */
const NOTICE_MS = 5_000;

/** `useCapture`の引数 */
interface Options {
  /** 撮る映像の要素 */
  videoRef: RefObject<HTMLVideoElement | null>;
  /** いま再生している実体。なければ撮らない */
  mediaId: number | null;
  /** 待っている移動の位置（録画の秒）。あれば映像のcurrentTimeの代わりに使う */
  pendingRecordSec: number | null;
  /** セッションの映像の0秒が、録画の何秒か */
  originSec: number;
  /** いまの位置（タイムラインの秒。分割された録画をつなげた時間軸） */
  currentLineSec: () => number;
  /** 字幕を表示しているときの、いまの字幕の絵（なければnull） */
  snapshotCaptions: (() => Promise<string | null>) | null;
}

/** `useCapture`が返す、キャプチャの状態と操作 */
export interface CaptureState {
  /** 撮影を送信中か。送信中は次を撮らない */
  busy: boolean;
  /** 直近の結果の知らせ。keyは出し直しのため。出していないときはnull */
  notice: (CaptureNotice & { key: number }) | null;
  /** 映像のいまの場面を撮る */
  capture: () => void;
  /** 知らせにポインタ・フォーカスが載っている間は消さない */
  holdNotice: (hold: boolean) => void;
}

/**
 * 再生画面のキャプチャ。いまの場面（と字幕）を送り、結果の知らせを一定時間出す。
 *
 * @param options 映像の要素、再生している実体、位置、字幕の絵を作る関数
 * @returns 送信中か、知らせ、撮る操作、知らせを消さない操作
 */
export function useCapture(options: Options): CaptureState {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<(CaptureNotice & { key: number }) | null>(null);
  const optionsRef = useRef(options);
  useEffect(() => {
    optionsRef.current = options;
  });
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const heldRef = useRef(false);
  const busyRef = useRef(false);

  const clearTimer = () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
  };
  const scheduleHide = useCallback(() => {
    clearTimer();
    timerRef.current = setTimeout(() => {
      if (!heldRef.current) setNotice(null);
    }, NOTICE_MS);
  }, []);

  useEffect(() => clearTimer, []);

  const capture = useCallback(() => {
    const current = optionsRef.current;
    const video = current.videoRef.current;
    if (busyRef.current || current.mediaId === null || video === null) return;
    const recordSec =
      current.pendingRecordSec ??
      current.originSec + (Number.isFinite(video.currentTime) ? video.currentTime : 0);
    const lineSec = current.currentLineSec();
    const mediaId = current.mediaId;
    busyRef.current = true;
    setBusy(true);
    void (async () => {
      let status = 0;
      let withCaptions = false;
      try {
        const captionsPng = (await current.snapshotCaptions?.().catch(() => null)) ?? null;
        withCaptions = captionsPng !== null;
        const response = await fetch('/api/captures', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            mediaId,
            recordSec: Math.max(0, recordSec),
            lineSec: Math.max(0, lineSec),
            ...(captionsPng === null ? {} : { captionsPng }),
          }),
        });
        status = response.status;
        if (response.ok) {
          const body = (await response.json().catch(() => null)) as {
            capture?: { withCaptions?: boolean };
          } | null;
          withCaptions = body?.capture?.withCaptions === true;
        } else if (status === 503) {
          const body = (await response.json().catch(() => null)) as { error?: string } | null;
          if (body?.error !== 'capture_busy') status = 0;
        }
      } catch {
        status = 0;
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
      setNotice({ ...captureNoticeOf(status, withCaptions), key: Date.now() });
      scheduleHide();
    })();
  }, [scheduleHide]);

  const holdNotice = useCallback(
    (hold: boolean) => {
      heldRef.current = hold;
      if (hold) clearTimer();
      else scheduleHide();
    },
    [scheduleHide],
  );

  return { busy, notice, capture, holdNotice };
}
