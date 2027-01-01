/**
 * 映像・音声の致命的な失敗の扱いのフック（再生画面）。
 *
 * 判定は`lib/player-recovery.ts`で行う。まず立て直し（`recoverMediaError`）を1度試し、だめなら位置をずらして
 * 作り直し、それでも続けば利用者に知らせる。失敗は`POST /api/playback/errors`でサーバーへ知らせる。
 *
 * @see docs/design/playback.md §12
 * @module
 */

'use client';

import type Hls from 'hls.js';
import { type RefObject, useCallback, useRef } from 'react';
import type { Resolution } from '@mirune/shared/domain';
import {
  type FailureMemory,
  NUDGE_SEC,
  type PlaybackErrorReport,
  canAutoNudge,
  rememberFailure,
  sanitizeReportText,
} from '../../lib/player-recovery';
import {
  type BeginOptions,
  NUDGE_NOTICE,
  PLAYBACK_FAILED_MESSAGE,
  RECOVER_WINDOW_MS,
  type Variant,
} from '../../lib/player-types';

/** {@link useMediaRecovery}の引数 */
interface Options {
  /** 再生する映像の要素 */
  videoRef: RefObject<HTMLVideoElement | null>;
  /** hls.jsのインスタンス。使っていなければ`null` */
  hlsRef: RefObject<Hls | null>;
  /** 再生セッションのid。まだなければ`null` */
  sessionRef: RefObject<string | null>;
  /** 再生している映像の種類 */
  variantRef: RefObject<Variant>;
  /** 選択している解像度 */
  resolutionRef: RefObject<Resolution | null>;
  /** 止まる前の位置（いまの録画の秒） */
  lastPositionRef: RefObject<number>;
  /** 始め直し（位置をずらして作り直すとき）。あとで決まるので、最新のものを呼ぶ参照 */
  beginRef: RefObject<((options: BeginOptions) => Promise<void>) | null>;
  /** 映像の失敗から立て直しを試みた時刻。短い間に2度目なら諦める（始め直しで空にするため、Playerが持つ） */
  recoveredAtRef: RefObject<number | null>;
  /** 映像の種類から、その映像のメディアidを求める。なければ`undefined` */
  mediaIdOf: (kind: Variant) => number | undefined;
  /** 録画の秒をタイムラインの秒にする */
  lineOf: (recordSec: number) => number;
  /** 再生を諦めてエラーにする */
  fail: (message: string) => void;
}

/**
 * 映像・音声の致命的な失敗を扱う関数を作る。
 *
 * @param input 映像・hls.js・セッションの参照と、始め直し・エラー表示の関数
 * @returns `failureRef`（立て直せなかった失敗の記憶）、`reportError`（サーバーへ知らせる）、`handleMediaFailure`（失敗の扱い）
 */
export function useMediaRecovery({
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
}: Options) {
  /** 立て直せなかった失敗の位置と、近い位置で続いた回数（位置をずらして作り直す回数の上限に使う） */
  const failureRef = useRef<FailureMemory | null>(null);

  /**
   * hls.jsの勧めどおり、映像の失敗からの立て直しを1度だけ試みる（復号器を作り直して同じ位置から続ける）。
   * 短い間に2度目なら諦めてfalseを返す
   */
  const tryRecoverMedia = useCallback((): boolean => {
    const hls = hlsRef.current;
    const video = videoRef.current;
    if (hls === null || video === null) return false;
    const now = Date.now();
    if (recoveredAtRef.current !== null && now - recoveredAtRef.current < RECOVER_WINDOW_MS) {
      return false;
    }
    recoveredAtRef.current = now;
    console.warn('映像の失敗から立て直す', video.error);
    hls.recoverMediaError();
    void video.play().catch(() => undefined);
    return true;
  }, [hlsRef, videoRef, recoveredAtRef]);

  /** 致命的なエラーをサーバーへ知らせる（webのログに残る）。届かなくても再生の扱いは変えない */
  const reportError = useCallback(
    (
      report: Omit<PlaybackErrorReport, 'mediaId' | 'positionSec' | 'message'> & {
        message: unknown;
      },
    ) => {
      const mediaId = mediaIdOf(variantRef.current);
      if (mediaId === undefined) return;
      const body: PlaybackErrorReport = {
        ...report,
        mediaId,
        message: sanitizeReportText(report.message),
        positionSec: Math.max(0, lastPositionRef.current),
      };
      void fetch('/api/playback/errors', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        keepalive: true,
      }).catch(() => undefined);
    },
    [mediaIdOf, variantRef, lastPositionRef],
  );

  /**
   * 映像・音声の致命的な失敗。立て直せない種類（初期化ファイルの形をブラウザが扱えない）と、立て直してもすぐ繰り返す
   * 失敗は、同じ位置から始めても同じ結果になるので、位置を数秒ずらしてセッションを作り直す。近い位置で続けて
   * 失敗したら（上限あり）、利用者に知らせる
   */
  const handleMediaFailure = useCallback(
    (info: {
      source: PlaybackErrorReport['source'];
      type: string;
      details: string;
      message: unknown;
      recoverable: boolean;
    }) => {
      const { recoverable, ...error } = info;
      if (recoverable && tryRecoverMedia()) {
        reportError({ ...error, action: 'recover' });
        return;
      }
      // 失敗の位置はタイムラインの秒で覚える（「もう一度再生する」の位置と同じ秒）
      const positionSec = lineOf(lastPositionRef.current);
      const memory = rememberFailure(failureRef.current, positionSec);
      failureRef.current = memory;
      if (sessionRef.current !== null && canAutoNudge(memory)) {
        console.warn('位置をずらして再生を作り直す', error);
        reportError({ ...error, action: 'nudge' });
        void beginRef.current?.({
          variant: variantRef.current,
          resolution: resolutionRef.current,
          startSec: positionSec + NUDGE_SEC,
          restart: true,
          notice: NUDGE_NOTICE,
          autoplay: true,
        });
        return;
      }
      console.warn('再生の致命的なエラー', error);
      reportError({ ...error, action: 'fail' });
      fail(PLAYBACK_FAILED_MESSAGE);
    },
    [
      tryRecoverMedia,
      reportError,
      fail,
      lineOf,
      lastPositionRef,
      sessionRef,
      beginRef,
      variantRef,
      resolutionRef,
    ],
  );

  return { failureRef, reportError, handleMediaFailure };
}
