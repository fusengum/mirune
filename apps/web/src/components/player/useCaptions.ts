/**
 * 字幕を映像に重ねるフック（`useCaptions`）。
 *
 * workerが書く字幕だけのTS（`captions.ts`）を少しずつ読み足し、PESをaribb24.jsに渡す。
 * aribb24.jsがvideo.currentTimeに合わせてCanvasに描く。
 *
 * - 字幕を表示しているときだけ読む（表示していないのに回線を使わない）。読み足しは256KBずつ、映像の先読みが
 *   6秒以上あるときのみ（映像の断片と取り合って再生が止まらないように）
 * - シークのあとと、途中で表示を始めたときは、feederを作り直して直前の字幕文を出し直す
 * - 文字は同梱のRounded M+ 1m for ARIB、または利用者が選んだ（このMiruneに入れた）Windows TVの字体（`lib/caption-font.ts`）。
 *   読み終えてから描き始める
 *
 * @see docs/design/playback.md §11
 * @see docs/design/capture.md §4
 * @module
 */

'use client';

import type { CanvasMainThreadRenderer, Controller, MPEGTSFeeder } from 'aribb24.js';
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import {
  CAPTIONS_FILE,
  CaptionTimeline,
  CaptionTsParser,
  refeedAfterSeek,
} from '@mirune/shared/playback';
import {
  bufferedAheadSec,
  interpretStep,
  rangeHeader,
  shouldFetchNow,
} from '../../lib/player-fetch';
import {
  type CaptionFontFamilies,
  type CaptionFontSource,
  loadCaptionFont,
} from '../../lib/caption-font';

/** `useCaptions`の引数 */
interface Options {
  /** 字幕を重ねる映像の要素 */
  videoRef: RefObject<HTMLVideoElement | null>;
  /** 字幕のCanvasを入れる面（映像と同じ大きさ。操作部より下に重なる） */
  layerRef: RefObject<HTMLDivElement | null>;
  /** いまのセッション。nullなら何もしない */
  sessionId: string | null;
  /** このセッションに字幕があるか（サーバーの答え） */
  available: boolean;
  /** 利用者が字幕を出す設定か。falseの間は何も読まない */
  enabled: boolean;
  /** その人が選んだ字体（サーバーが決めた、入っているもの）。同梱の字体で描くときはnull */
  captionFont: CaptionFontSource | null;
  /** 映像のcurrentTimeが、字幕のPTSより何秒遅れているか（Live.mediaShiftSec）。字幕の時刻をその分だけ前に寄せる */
  mediaShiftSec?: number;
}

/** 読み足しの間隔。続きがあるとき（先読みの確認を挟む）、伸びている間、しばらく伸びていないとき */
const NEXT_CHUNK_MS = 300;
const POLL_MS = 3_000;
const IDLE_POLL_MS = 10_000;
/** 読み足しで何も増えない回数がこれに達したら、間隔を広げる */
const IDLE_AFTER = 3;
/** シークのあと、直前の字幕文を出し直すまでの待ち */
const REFEED_DELAY_MS = 300;

/** `useCaptions`が返す、字幕の状態と操作 */
export interface CaptionsState {
  /** 字幕文が1つでも届いたか（ボタンの状態の目安） */
  hasCaptions: boolean;
  /**
   * いまの時刻に出ている字幕だけを、透明なPNG（base64）に描き直す。高さ1080、幅は映像の縦横比
   * （キャプチャで元の映像に重ねる）。字幕を表示していない、字幕文が出ていなければnull
   */
  snapshotPng: () => Promise<string | null>;
}

/** 字幕の絵を描き直すとき、シークのあとの出し直しの分だけ先も見る（秒） */
const REFEED_LOOKAHEAD_SEC = 0.1;

/** キャプチャに重ねる字幕の絵の高さ */
const SNAPSHOT_HEIGHT = 1080;

interface CaptionParts {
  /** いまのfeeder。字幕文の取得に使う */
  feeder: MPEGTSFeeder;
  /** 描き直しに使う描き手のクラス */
  Renderer: typeof CanvasMainThreadRenderer;
  /** 描くときの字体 */
  font: CaptionFontFamilies;
}

/**
 * 字幕を映像に重ねる。字幕を表示していて、セッションに字幕があるときだけ字幕のTSを読み足して描く。
 *
 * @param options 映像・字幕を描く面・セッション・字幕の有無と設定・字体・映像と字幕の時刻のずれ
 * @returns 字幕文が届いたかと、いまの字幕を絵にする関数
 */
export function useCaptions({
  videoRef,
  layerRef,
  sessionId,
  available,
  enabled,
  captionFont,
  mediaShiftSec = 0,
}: Options): CaptionsState {
  const fontKind = captionFont?.kind;
  const fontUrl = captionFont?.url;
  /** 字幕文が届いたセッション（別のセッションになれば数えない） */
  const [found, setFound] = useState<string | null>(null);
  /** 描き直しに使う、いまのfeederと描き手の型（表示している間のみ） */
  const partsRef = useRef<CaptionParts | null>(null);

  useEffect(() => {
    const video = videoRef.current;
    const layer = layerRef.current;
    if (sessionId === null || !available || !enabled || video === null || layer === null) return;
    const abort = new AbortController();
    const { signal } = abort;
    let stopped = false;
    // 関数にして呼ぶ（変数のままだと、型の絞り込みで「常にfalse」と見なされる）
    const isStopped = () => stopped;
    const url = `/api/playback/hls/${sessionId}/${CAPTIONS_FILE}`;
    const parser = new CaptionTsParser();
    const timeline = new CaptionTimeline();
    const source =
      fontKind === undefined || fontUrl === undefined ? null : { kind: fontKind, url: fontUrl };
    let font: CaptionFontFamilies | null = null;
    let lib: {
      MPEGTSFeeder: typeof MPEGTSFeeder;
      CanvasMainThreadRenderer: typeof CanvasMainThreadRenderer;
    } | null = null;
    let feeder: MPEGTSFeeder | null = null;
    let controller: Controller | null = null;
    let offset = 0;
    let idle = 0;
    let lastFetchAt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    /** 最初の読み込みが終わったら、いまの位置の字幕文を出し直す（途中で表示を始めたとき） */
    let initialLoad = true;

    const feedUnits = (units: { pts: number; payload: Uint8Array; management: boolean }[]) => {
      for (const parsed of units) {
        const unit = mediaShiftSec === 0 ? parsed : { ...parsed, pts: parsed.pts - mediaShiftSec };
        timeline.add(unit);
        feeder?.feedB24(unit.payload, unit.pts);
      }
      if (timeline.hasStatements) setFound(sessionId);
    };

    /**
     * 直前の字幕文を出し直す。aribb24.jsのfeederはシークのあとに表示を消し、飛んだ先の直前の1単位より後の
     * ものから再生するので、直前の字幕文は出ない。feederを作り直し、届いている単位を時刻順に入れ直したうえで、
     * 直前の管理データと字幕文をいまの時刻のすぐ先に入れる（部品の内部の状態に頼らない）
     */
    let refeedTimer: ReturnType<typeof setTimeout> | null = null;
    const refeed = () => {
      refeedTimer = null;
      if (feeder === null || controller === null || lib === null || font === null || isStopped()) {
        return;
      }
      if (video.seeking) {
        refeedTimer = setTimeout(refeed, REFEED_DELAY_MS);
        return;
      }
      const fresh = new lib.MPEGTSFeeder();
      controller.attachFeeder(fresh);
      feeder.destroy();
      feeder = fresh;
      partsRef.current = { feeder: fresh, Renderer: lib.CanvasMainThreadRenderer, font };
      for (const unit of timeline.all()) fresh.feedB24(unit.payload, unit.pts);
      for (const { unit, at } of refeedAfterSeek(timeline, video.currentTime)) {
        fresh.feedB24(unit.payload, at);
      }
    };
    // hls.jsは飛んだ直後に位置を少し動かすことがあるので、落ち着いてから（seekedの少しあと、seekingでないとき）
    const onSeeked = () => {
      if (refeedTimer !== null) clearTimeout(refeedTimer);
      refeedTimer = setTimeout(refeed, REFEED_DELAY_MS);
    };

    const schedule = (ms: number) => {
      if (isStopped()) return;
      timer = setTimeout(() => void poll(), ms);
    };

    const poll = async () => {
      if (isStopped()) return;
      // 映像の先読みが足りないときは、映像を優先して待つ（ただし3秒に1回は読む）
      if (!shouldFetchNow(bufferedAheadSec(video), Date.now() - lastFetchAt)) {
        schedule(NEXT_CHUNK_MS);
        return;
      }
      lastFetchAt = Date.now();
      let step: ReturnType<typeof interpretStep> = null;
      try {
        const response = await fetch(url, {
          signal,
          cache: 'no-store',
          headers: { range: rangeHeader(offset) },
        });
        step = interpretStep(
          response.status,
          new Uint8Array(await response.arrayBuffer()),
          response.headers.get('content-range'),
          offset,
        );
      } catch {
        // 読めなかった（中断を含む）。次の読み足しで試す
      }
      if (isStopped()) return;
      if (step !== null && step.bytes.length > 0) {
        offset = step.offset;
        idle = 0;
        feedUnits(parser.push(step.bytes));
        if (step.more) {
          schedule(NEXT_CHUNK_MS);
          return;
        }
      } else {
        idle += 1;
      }
      // 末尾のPESは次のPUSIが来るまで組み立て中のまま。続きがないときは、持っている分を出す
      feedUnits(parser.flush());
      if (initialLoad) {
        initialLoad = false;
        onSeeked();
      }
      schedule(idle >= IDLE_AFTER ? IDLE_POLL_MS : POLL_MS);
    };

    void Promise.all([import('aribb24.js'), loadCaptionFont(source)])
      .then(([loaded, families]) => {
        if (isStopped()) return;
        lib = loaded;
        font = families;
        controller = new loaded.Controller();
        feeder = new loaded.MPEGTSFeeder();
        const renderer = new loaded.CanvasMainThreadRenderer({
          font: families,
          resize: { target: 'video', objectFit: 'contain' },
        });
        // 映像を先に付ける（feederを先に付けると、attachMediaが付け直してfeederを3度初期化する）
        controller.attachMedia(video, layer);
        controller.attachRenderer(renderer);
        controller.attachFeeder(feeder);
        partsRef.current = { feeder, Renderer: loaded.CanvasMainThreadRenderer, font: families };
        video.addEventListener('seeked', onSeeked);
        void poll();
      })
      .catch((error: unknown) => {
        console.warn('字幕の部品を読み込めなかった', error);
      });

    return () => {
      stopped = true;
      partsRef.current = null;
      abort.abort();
      if (timer !== null) clearTimeout(timer);
      if (refeedTimer !== null) clearTimeout(refeedTimer);
      video.removeEventListener('seeked', onSeeked);
      controller?.detachMedia();
      controller?.detachFeeder();
      feeder?.destroy();
      // Canvasはaribb24.jsが面に足したもの。面ごと空にする
      layer.replaceChildren();
    };
  }, [sessionId, available, enabled, videoRef, layerRef, fontKind, fontUrl, mediaShiftSec]);

  const snapshotPng = useCallback(async (): Promise<string | null> => {
    const parts = partsRef.current;
    const video = videoRef.current;
    if (parts === null || video === null || video.videoHeight === 0) return null;
    // aribb24.jsのController.repaintと同じ判定：その時刻の字幕があり、表示の長さの中。シークのあとの出し直し
    // （refeedAfterSeek）は直前の字幕文を今の時刻の0.05〜0.06秒先に入れるので、止めたままでも撮れるよう少し先も見る
    const content =
      [video.currentTime, video.currentTime + REFEED_LOOKAHEAD_SEC]
        .map((time) => ({ time, content: parts.feeder.content(time) }))
        .find(({ time, content: c }) => c !== null && time < c.pts + c.duration)?.content ?? null;
    if (content === null) return null;
    const width = Math.round((SNAPSHOT_HEIGHT * video.videoWidth) / video.videoHeight);
    const renderer = new parts.Renderer({
      font: parts.font,
      resize: { target: 'video', objectFit: 'contain' },
    });
    try {
      renderer.onVideoResize(width, SNAPSHOT_HEIGHT);
      renderer.render(
        structuredClone(content.state),
        structuredClone(content.data),
        structuredClone(content.info),
      );
      const blob = await new Promise<Blob | null>((resolve) => {
        renderer.getPresentationCanvas().toBlob(resolve, 'image/png');
      });
      if (blob === null) return null;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      return btoa(binary);
    } finally {
      renderer.destroy();
    }
  }, [videoRef]);

  return { hasCaptions: found !== null && found === sessionId, snapshotPng };
}
