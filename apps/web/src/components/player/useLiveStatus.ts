/**
 * 録画中の番組の状態を取り直すフック（再生画面）。
 *
 * @see docs/design/playback.md §9.4
 * @module
 */

'use client';

import { type RefObject, useEffect } from 'react';
import { LIVE_POLL_MS, type Live } from '../../lib/player-types';

/**
 * 録画中の番組の、読める範囲と生放送からの遅れを定期的に取り直すフック。
 *
 * `GET /api/playback/sessions/{id}/status`を`LIVE_POLL_MS`ごとに呼ぶ。字幕・データ放送・音声の数は始めに
 * 決まった値のまま変えない。別のセッションに替わっていたら結果を捨てる。
 *
 * @param input 録画中の状態、セッションの参照、状態の更新関数
 */
export function useLiveStatus({
  live,
  sessionRef,
  liveRef,
  setLive,
}: {
  live: Live | null;
  sessionRef: RefObject<string | null>;
  liveRef: RefObject<Live | null>;
  setLive: (live: Live) => void;
}): void {
  const liveSessionId = live?.sessionId ?? null;
  const liveRecording = live?.recording === true;
  useEffect(() => {
    if (liveSessionId === null || !liveRecording) return;
    const timer = setInterval(() => {
      void fetch(`/api/playback/sessions/${liveSessionId}/status`)
        .then(async (response) => {
          if (!response.ok) return;
          const body = (await response.json()) as {
            recording?: boolean;
            readableSec?: number | null;
            delaySec?: number | null;
          };
          if (sessionRef.current !== liveSessionId) return;
          const previous = liveRef.current;
          const next: Live = {
            sessionId: liveSessionId,
            recording: body.recording === true,
            readableSec: body.readableSec ?? null,
            delaySec: body.delaySec ?? null,
            captions: previous?.captions ?? false,
            dataBroadcast: previous?.dataBroadcast ?? false,
            audioCount: previous?.audioCount ?? 0,
            ...(previous?.mediaShiftSec === undefined
              ? {}
              : { mediaShiftSec: previous.mediaShiftSec }),
          };
          liveRef.current = next;
          setLive(next);
        })
        .catch(() => undefined);
    }, LIVE_POLL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [liveSessionId, liveRecording, sessionRef, liveRef, setLive]);
}
