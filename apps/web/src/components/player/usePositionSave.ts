/**
 * 続きの位置の保存のフック（再生画面）。
 *
 * 再生中は一定の間隔で`POST /api/watch-state`へ保存する。一時停止・最後まで見たときはPlayerが呼ぶ。
 * ページを離れるときは`sendBeacon`で送る。
 *
 * @see docs/design/playback.md §10.2
 * @module
 */

'use client';

import type { WatchEntry } from '@mirune/shared/db';
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { newPlayId } from '../../lib/play-id';
import { shouldTrackPosition } from '../../lib/player-end';
import { SAVE_MIN_MOVE_SEC, SAVE_POSITION_MS, type Variant } from '../../lib/player-types';
import { MIN_RESUME_SEC } from '../../lib/watch-resume';

/** {@link usePositionSave}の引数 */
interface Options {
  /** 再生する映像の要素 */
  videoRef: RefObject<HTMLVideoElement | null>;
  /** 再生セッションのid。まだなければ`null` */
  sessionRef: RefObject<string | null>;
  /** 保留中の移動の位置。なければ`null` */
  pendingRef: RefObject<number | null>;
  /** セッションの映像の0秒が、いまの録画の頭から何秒の位置か（録画の秒） */
  originRef: RefObject<number>;
  /** 止まる前の位置（いまの録画の秒）。エラーで映像が空になる前の値 */
  lastPositionRef: RefObject<number>;
  /** 再生している映像の種類 */
  variantRef: RefObject<Variant>;
  /** いま再生している録画の、指定した映像の実体の番号 */
  mediaIdOf: (kind: Variant) => number | undefined;
  /** 再生中か。再生中だけ定期保存する */
  playing: boolean;
  /** 開いた入口（再生の記録用） */
  entry: WatchEntry;
}

/**
 * 続きの位置を保存する関数を作る。
 *
 * @param input 映像・セッションの参照と、再生中か、開いた入口
 * @returns `postPosition`（位置を送る）と`savePosition`（条件を見てから保存する）
 */
export function usePositionSave({
  videoRef,
  sessionRef,
  pendingRef,
  originRef,
  lastPositionRef,
  variantRef,
  mediaIdOf,
  playing,
  entry,
}: Options) {
  /** この再生の識別子（再生画面を開くごとに1つ。サーバーが同じ再生の報せを1行にまとめる） */
  const [playId] = useState(newPlayId);
  /** 直前に保存した位置（録画の秒）。ほとんど動いていなければ保存しない */
  const savedAtRef = useRef<number | null>(null);

  /** 続きの位置を送る（いまの録画の頭からの秒）。ページを離れるときはsendBeaconで送る */
  const postPosition = useCallback(
    (positionSec: number, beacon: boolean) => {
      const mediaId = mediaIdOf(variantRef.current);
      if (mediaId === undefined) return;
      savedAtRef.current = positionSec;
      const body = JSON.stringify({
        mediaId,
        positionSec: Math.round(positionSec * 10) / 10,
        playId,
        entry,
      });
      const url = '/api/watch-state';
      if (beacon && navigator.sendBeacon(url, new Blob([body], { type: 'application/json' }))) {
        return;
      }
      void fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        keepalive: true,
      }).catch(() => undefined);
    },
    [mediaIdOf, variantRef, playId, entry],
  );

  /**
   * 続きの位置（録画の頭からの秒）をサーバーに保存する。再生していないとき、移動の保留中、始めの数秒、
   * 直前から動いていないときは保存しない。ページを離れるときはsendBeaconで送る。
   * 映像が空になっている（エラーのあと、currentTimeが0に戻っている）ときは、止まる前の位置を送る。
   */
  const savePosition = useCallback(
    (beacon = false) => {
      const video = videoRef.current;
      if (video === null || sessionRef.current === null || pendingRef.current !== null) return;
      const positionSec = shouldTrackPosition({
        currentTime: video.currentTime,
        readyState: video.readyState,
        errored: video.error !== null,
      })
        ? originRef.current + video.currentTime
        : lastPositionRef.current;
      if (positionSec < MIN_RESUME_SEC) return;
      const saved = savedAtRef.current;
      if (saved !== null && Math.abs(positionSec - saved) < SAVE_MIN_MOVE_SEC) return;
      postPosition(positionSec, beacon);
    },
    [videoRef, sessionRef, pendingRef, originRef, lastPositionRef, postPosition],
  );

  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => {
      const video = videoRef.current;
      if (video !== null && !video.paused) savePosition();
    }, SAVE_POSITION_MS);
    return () => {
      clearInterval(timer);
    };
  }, [playing, videoRef, savePosition]);

  return { postPosition, savePosition };
}
