/**
 * データ放送を録画の再生で動かすフック。
 *
 * workerがTSから取り出したメッセージ（`data.jsonl`）を少しずつ読み足し、再生位置まで届いた分をweb-bmlの
 * `BMLBrowser`に流す。BMLの画面（960×540）は面に収まる大きさに縮めて中央に置き、映像はBMLが指す矩形に重ねる
 * （videoPlaneMode）。通信が必要な部分は動かさない。
 *
 * 回線のため、「d」を押すまでは何も読まない（開始直後に数MBを取ると映像のセグメントと取り合って再生が止まる）。
 * 押したら256KBずつ、映像の先読みが6秒以上あるときのみ読み足し、文書が始まったらdを渡して開く。
 * 自動表示（`autoOpen`。利用者の設定）は、dを待たずに同じ決まりで読み始め、
 * dは渡さない。放送側が文書を表示したら、開いているとして出す（テレビと同じ）。
 *
 * @see docs/design/playback.md §11.2
 * @module
 */

'use client';

import {
  type CSSProperties,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import type { BMLBrowser } from 'web-bml';
import { DATA_BROADCAST_FILE } from '@mirune/shared/playback';
import {
  type BmlElementFacts,
  type VideoRect,
  DataCursor,
  DataLineReader,
  bmlFit,
  drawsOverVideo,
  isBmlOpen,
  videoRectStyle,
} from '../../lib/player-bml';
import {
  bufferedAheadSec,
  interpretStep,
  rangeHeader,
  shouldFetchNow,
} from '../../lib/player-fetch';

/** {@link useDataBroadcast}の引数 */
interface Options {
  /** 再生する映像の要素 */
  videoRef: RefObject<HTMLVideoElement | null>;
  /** 面（16:9）。BMLの画面をこの幅に合わせて縮める */
  stageRef: RefObject<HTMLDivElement | null>;
  /** BMLの画面を入れる要素（面の左上に置き、transformで縮める） */
  layerRef: RefObject<HTMLDivElement | null>;
  /** 再生セッションのid。まだなければ`null` */
  sessionId: string | null;
  /** このセッションにデータ放送があるか（サーバーの答え） */
  available: boolean;
  /** 映像のcurrentTimeが、データ放送の時刻より何秒遅れているか（Live.mediaShiftSec） */
  mediaShiftSec?: number;
  /** 「d」を待たずに読み始め、放送側が表示した画面を出す（データ放送の自動表示） */
  autoOpen?: boolean;
}

/** データ放送の表示状態と操作 */
export interface DataBroadcastState {
  /** 「d」を出してよいか（このセッションにデータ放送がある） */
  available: boolean;
  /** 「d」を押してから文書が開くまで（読み込み中の案内を出す） */
  loading: boolean;
  /**
   * データ放送が開いているか。BMLの文書が見えていて（invisibleでない）、映像を画面の一部に縮めているか、
   * 全面の映像の上に何かを描いている状態（{@link isBmlOpen}）。始まった直後の文書は見えていても透明で
   * 映像が全面なので、開いているとは見なさない
   */
  open: boolean;
  /** 映像を置く位置（BMLが指す矩形）。nullならふだんの置き方 */
  videoStyle: CSSProperties | null;
  /** BMLの画面の大きさ（px）と倍率、面の中の位置（px）。layerのstyleに使う */
  screen: { width: number; height: number; scale: number; x: number; y: number };
  /** 「d」：まだ読んでいなければ読み始めて開く。動いていればdをBMLに渡す（BML側が開閉する） */
  toggle: () => void;
  /** リモコンのキーをBMLに渡す（keyCodeToAribKeyが知るキーのみ） */
  sendKey: (key: string) => boolean;
}

type WebBml = Awaited<ReturnType<typeof loadWebBml>>;
type Browser = BMLBrowser;

const loadWebBml = () => import('web-bml');

/** セッションごとの状態。別のセッションになれば初期値に戻る（sessionIdで見分ける） */
interface BmlState {
  /** この状態が属するセッションのid */
  sessionId: string | null;
  /** 「d」が押され、読み始めた */
  wanted: boolean;
  /** 「d」が押されたが、まだ文書が始まっていない（始まったら渡す） */
  opening: boolean;
  /** BMLの読み込みが済んだ */
  ready: boolean;
  /** BMLの文書が見えている（invisibleでない） */
  visible: boolean;
  /** BMLの文書が全面の映像の上に何かを描いている（参加の案内など、映像を縮めない画面） */
  drawn: boolean;
  /**
   * 文書がdで閉じなかったので、プレーヤーの側で閉じた（映像を全面に戻し、BMLの画面を隠す）。文書が見えなくなるか、
   * もう一度dを押したら戻す
   */
  dismissed: boolean;
  /** 映像を置く位置。`null`ならふだんの置き方 */
  videoStyle: CSSProperties | null;
  /** BMLの画面の大きさ（px）と倍率、面の中の位置（px） */
  screen: { width: number; height: number; scale: number; x: number; y: number };
}
const initialState = (sessionId: string | null): BmlState => ({
  sessionId,
  wanted: false,
  opening: false,
  ready: false,
  visible: false,
  drawn: false,
  dismissed: false,
  videoStyle: null,
  screen: { width: 960, height: 540, scale: 1, x: 0, y: 0 },
});

/** 読み足しの間隔。続きがあるとき（先読みの確認を挟む）、伸びている間、しばらく伸びていないとき */
const NEXT_CHUNK_MS = 300;
const POLL_MS = 3_000;
const IDLE_POLL_MS = 10_000;
const IDLE_AFTER = 3;
/** 再生位置に合わせてメッセージを流す間隔 */
const PUMP_MS = 250;
/** dを受け付ける文書になってから、押されていたdを渡すまでの待ち（起動の文書が続けて切り替わるため） */
const OPEN_AFTER_LOAD_MS = 400;
/** dを渡しても開かなかったとき、もう一度渡すまでの待ちと回数 */
const OPEN_RETRY_MS = 3_000;
const OPEN_RETRIES = 3;
/**
 * それでも何も出ていないときに、さらに渡す回数。起動の文書が続けて切り替わり、最後の文書がdを受け付けるまで
 * 時間がかかることがある（番組によっては、押してから約9秒。最初の3回は起動の途中の文書が受け取って無視する）。
 * 何かが出ていれば渡さない（出ている画面にdを渡すと閉じるため）
 */
const OPEN_EXTRA_RETRIES = 2;
/**
 * 押されていたdを渡し終えてから、開いたかの判断を締めるまでの待ち。映像を縮めない画面は、文書が始まってから
 * 自分で出ることがある（番組の参加の案内には、読み込みから約2秒で出るものがある）
 */
const OPEN_SETTLE_MS = 3_000;
/** 閉じるためにdを渡してから、文書が閉じたかを見るまで */
const CLOSE_FALLBACK_MS = 1_000;
/** 端末のフォント。BMLの丸ゴシック・角ゴシックに当てる（フォントの配布はしない） */
const LOCAL_ROUND =
  "local('Hiragino Maru Gothic ProN'), local('HiraMaruProN-W4'), local('BIZ UDPGothic'), local('Yu Gothic Medium'), local('Noto Sans CJK JP')";
const LOCAL_SQUARE =
  "local('Hiragino Sans'), local('HiraginoSans-W3'), local('BIZ UDPGothic'), local('Yu Gothic Medium'), local('Noto Sans CJK JP')";

const noop = () => undefined;

/**
 * 状態からデータ放送が開いているかを決める（{@link isBmlOpen}）。
 *
 * @param state このセッションの状態
 * @returns 開いていればtrue
 */
const openOf = (state: BmlState): boolean =>
  isBmlOpen({
    visible: state.visible,
    shrunk: state.videoStyle !== null,
    drawn: state.drawn,
    opening: state.opening,
    dismissed: state.dismissed,
  });

/**
 * BMLの文書の要素ごとに、描いているかの判断の材料を取る（{@link drawsOverVideo}に渡す）。
 *
 * @param root BMLの文書のshadow root
 * @yields 要素の材料
 */
function* elementFacts(root: ShadowRoot): Generator<BmlElementFacts> {
  for (const element of root.querySelectorAll('*')) {
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    yield {
      tag: element.tagName.toLowerCase(),
      type: (element.getAttribute('type') ?? '').toLowerCase(),
      data: element.getAttribute('data') ?? '',
      visibility: style.visibility,
      display: style.display,
      opacity: Number.parseFloat(style.opacity),
      width: rect.width,
      height: rect.height,
      backgroundColor: style.backgroundColor,
      backgroundImage: style.backgroundImage,
      hasText: Array.from(element.childNodes).some(
        (node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim() !== '',
      ),
    };
  }
}

/**
 * データ放送の状態と、「d」・リモコンのキーの操作を返す。
 *
 * `GET /api/playback/hls/{sessionId}/data.jsonl`をRangeで読み足し、再生位置に合わせてBMLに流す。
 *
 * @param input 映像・面・BMLの画面の要素、セッションのid、データ放送の有無、映像と放送の時刻のずれ
 * @returns データ放送の表示状態と操作
 */
export function useDataBroadcast({
  videoRef,
  stageRef,
  layerRef,
  sessionId,
  available,
  mediaShiftSec = 0,
  autoOpen = false,
}: Options): DataBroadcastState {
  const [state, setState] = useState<BmlState>(() => initialState(null));
  /** mediaShiftSecのコピー（流す処理から読む。セッションごとに決まり、流し直さない） */
  const shiftRef = useRef(mediaShiftSec);
  useEffect(() => {
    shiftRef.current = mediaShiftSec;
  }, [mediaShiftSec]);
  const browserRef = useRef<Browser | null>(null);
  const libRef = useRef<WebBml | null>(null);
  const screenRef = useRef({ width: 960, height: 540 });
  /** state.openingのコピー（文書が始まったときの処理から読む） */
  const openingRef = useRef(false);
  /**
   * BMLの文書がいま何かを出しているか（見えていて、映像を縮めているか、映像の上に描いている）。閉じるときに、
   * 文書がdで閉じたかを見る
   */
  const bmlShowingRef = useRef(false);

  const wanted = autoOpen || (state.sessionId === sessionId && state.wanted);
  const opening = state.sessionId === sessionId && state.opening;
  useEffect(() => {
    openingRef.current = opening;
  }, [opening]);

  useEffect(() => {
    const video = videoRef.current;
    const stage = stageRef.current;
    const layer = layerRef.current;
    if (
      sessionId === null ||
      !available ||
      !wanted ||
      video === null ||
      stage === null ||
      layer === null
    ) {
      return;
    }
    const abort = new AbortController();
    const { signal } = abort;
    let stopped = false;
    const isStopped = () => stopped;
    /**
     * このセッションの状態を更新する（別のセッションの状態は上書きしない）。
     *
     * @param patch 更新する項目
     */
    const update = (patch: Partial<Omit<BmlState, 'sessionId'>>) => {
      setState((previous) => ({
        ...(previous.sessionId === sessionId ? previous : initialState(sessionId)),
        ...patch,
      }));
    };
    const url = `/api/playback/hls/${sessionId}/${DATA_BROADCAST_FILE}`;
    const reader = new DataLineReader();
    const cursor = new DataCursor();
    let browser: Browser | null = null;
    let offset = 0;
    let idle = 0;
    let lastFetchAt = 0;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let pumpTimer: ReturnType<typeof setInterval> | null = null;
    let openTimer: ReturnType<typeof setTimeout> | null = null;
    let openTries = 0;
    /** 押されていたdを渡し終え、待ちも過ぎた（ここからは描いているだけでも開いたと見なす） */
    let pressesDone = false;

    let fit = bmlFit(stage.clientWidth, stage.clientHeight, screenRef.current);
    /**
     * BMLが指す映像の矩形（BMLの画面のpx）と、文書が見えているか。BMLは文書が見えない間（invisible）に矩形を
     * 知らせ、dで開いたときは「見える」だけを知らせることがある（矩形は前のまま）。なので見えない間も矩形を捨てず、
     * 2つがそろったら開いたと見なす。面の大きさが変わったら（全画面の出入り）置き直す
     */
    let videoRect: VideoRect | null = null;
    let visibleNow = false;
    /** 文書が全面の映像の上に何かを描いているか（{@link measureDrawn}が更新する） */
    let drawnNow = false;
    const settle = () => {
      const videoStyle =
        videoRect === null ? null : videoRectStyle(videoRect, screenRef.current, fit);
      const shrunk = videoStyle !== null;
      const showing = visibleNow && (shrunk || drawnNow);
      bmlShowingRef.current = showing;
      if (openingRef.current) {
        // 見えていて映像が画面の一部に縮んだ（最初の数回を渡し終えたあとは、映像の上に描いたのでもよい）＝開いた
        const drawnCounts = pressesDone || openTries > OPEN_RETRIES;
        const opened = visibleNow && (shrunk || (drawnCounts && drawnNow));
        // dを渡し終えても何も出ない文書は、読み込み中の案内を下ろす（次のdは文書に渡す）
        if (opened || pressesDone) {
          openingRef.current = false;
          if (openTimer !== null) clearTimeout(openTimer);
          openTimer = null;
          update({
            visible: visibleNow,
            videoStyle,
            drawn: drawnNow,
            opening: false,
            dismissed: false,
          });
          return;
        }
      }
      update({
        visible: visibleNow,
        videoStyle,
        drawn: drawnNow,
        ...(showing ? {} : { dismissed: false }),
      });
    };
    /**
     * BMLの文書（shadow root）が、映像の上に何かを描いているかを測り直す。文書の中の画面の切り替え（参加の案内が
     * 出る・消える）はBMLの知らせがないので、要素の変化を見張って測る。変化が続いても1コマに1回にまとめる
     */
    let shadow: ShadowRoot | null = null;
    let measureFrame: number | null = null;
    const measureDrawn = () => {
      measureFrame = null;
      if (isStopped()) return;
      const next = shadow !== null && visibleNow && drawsOverVideo(elementFacts(shadow));
      if (next === drawnNow) return;
      drawnNow = next;
      settle();
    };
    const scheduleMeasure = () => {
      if (measureFrame !== null) return;
      measureFrame = requestAnimationFrame(measureDrawn);
    };
    const mutations = new MutationObserver(scheduleMeasure);
    const rescale = () => {
      fit = bmlFit(stage.clientWidth, stage.clientHeight, screenRef.current);
      update({ screen: { ...screenRef.current, ...fit } });
      settle();
    };
    const observer = new ResizeObserver(rescale);
    observer.observe(stage);

    const pressD = () => {
      const current = browser;
      const lib = libRef.current;
      if (current === null || lib === null) return;
      const code = lib.keyCodeToAribKey('d');
      if (code === -1) return;
      current.content.processKeyDown(code);
      current.content.processKeyUp(code);
    };

    /**
     * BMLBrowserは容れ物にshadow rootを作り、destroyしても外さない。作り直すたびに新しい子要素を容れ物にする。
     * shadow rootは閉じた（closed）ものなので、作るときに受け取って、描いているかを測るのに使う
     */
    let host: HTMLDivElement | null = null;
    const newHost = (): HTMLDivElement => {
      host?.remove();
      mutations.disconnect();
      shadow = null;
      const next = document.createElement('div');
      next.style.width = '100%';
      next.style.height = '100%';
      const attach = next.attachShadow.bind(next);
      next.attachShadow = (init: ShadowRootInit) => {
        const root = attach(init);
        shadow = root;
        mutations.observe(root, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ['style', 'class', 'data', 'src'],
        });
        return root;
      };
      layer.appendChild(next);
      host = next;
      return next;
    };
    const createBrowser = (lib: WebBml): Browser => {
      const next = new lib.BMLBrowser({
        containerElement: newHost(),
        // 映像は面に置いたままにし、BMLが指す矩形に合わせて動かす（videoPlaneMode）。ここには空の要素を渡す
        mediaElement: document.createElement('div'),
        videoPlaneModeEnabled: true,
        indicator: {
          setUrl: noop,
          setReceivingStatus: noop,
          setNetworkingGetStatus: noop,
          setNetworkingPostStatus: noop,
          setEventName: noop,
        },
        fonts: {
          roundGothic: { source: LOCAL_ROUND },
          boldRoundGothic: { source: LOCAL_ROUND, descriptors: { weight: 'bold' } },
          squareGothic: { source: LOCAL_SQUARE },
        },
        epg: { tune: () => false },
        // 通信はしない（未接続と答える）
        ip: { isIPConnected: () => 0, getConnectionType: () => 0 },
        storagePrefix: 'mirune-bml-',
        log: { level: 'error' },
      });
      next.addEventListener('load', (event) => {
        screenRef.current = event.detail.resolution;
        rescale();
        update({ ready: true });
      });
      /**
       * 押されていたdを渡す。文書がdを受け付ける（usedKeyListにdata-button）ようになってから、起動の文書が
       * 続けて切り替わるのを待って渡す。開かなければ（起動の途中で無視された）数秒おきに数回まで渡し直す。
       *
       * @param delayMs 渡すまでの待ち（ミリ秒）
       */
      const scheduleOpen = (delayMs: number) => {
        if (!openingRef.current) return;
        if (openTimer !== null) clearTimeout(openTimer);
        openTimer = setTimeout(
          () => {
            openTimer = null;
            if (!openingRef.current || isStopped()) return;
            // 渡し終えた（最初の数回のあとで何かが出ている、または回数を使い切った）：映像を縮めない画面
            // （全面の映像の上に描く）でも開いたと見なせるようにする
            if (
              (openTries >= OPEN_RETRIES && bmlShowingRef.current) ||
              openTries >= OPEN_RETRIES + OPEN_EXTRA_RETRIES
            ) {
              pressesDone = true;
              settle();
              return;
            }
            openTries += 1;
            pressD();
            scheduleOpen(OPEN_RETRY_MS);
          },
          openTries >= OPEN_RETRIES + OPEN_EXTRA_RETRIES
            ? Math.max(delayMs, OPEN_SETTLE_MS)
            : delayMs,
        );
      };
      next.addEventListener('usedkeylistchanged', (event) => {
        if (event.detail.usedKeyList.has('data-button')) scheduleOpen(OPEN_AFTER_LOAD_MS);
      });
      next.addEventListener('invisible', (event) => {
        visibleNow = !event.detail;
        settle();
        scheduleMeasure();
      });
      next.addEventListener('videochanged', (event) => {
        videoRect = event.detail.clientRect;
        settle();
        scheduleMeasure();
      });
      return next;
    };

    const destroyBrowser = (target: Browser) => {
      try {
        target.destroy();
      } catch (error) {
        console.warn('データ放送の部品を片づけられなかった', error);
      }
    };

    const pump = () => {
      const current = browser;
      const lib = libRef.current;
      if (current === null || lib === null) return;
      const t = (Number.isFinite(video.currentTime) ? video.currentTime : 0) + shiftRef.current;
      if (cursor.rewound(t)) {
        // 後ろへ飛んだ：BMLを作り直して頭から流し直す（画面の状態は巻き戻せないため）
        destroyBrowser(current);
        cursor.reset();
        videoRect = null;
        visibleNow = false;
        drawnNow = false;
        bmlShowingRef.current = false;
        update({ visible: false, drawn: false, videoStyle: null, dismissed: false });
        browser = createBrowser(lib);
        browserRef.current = browser;
      }
      for (const line of cursor.take(t)) {
        try {
          (browser ?? current).emitMessage(line.msg as Parameters<Browser['emitMessage']>[0]);
        } catch (error) {
          console.warn('データ放送のメッセージを処理できなかった', error);
        }
      }
    };

    const schedule = (ms: number) => {
      if (isStopped()) return;
      pollTimer = setTimeout(() => void poll(), ms);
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
        for (const line of reader.push(step.bytes)) cursor.add(line);
        if (step.more) {
          schedule(NEXT_CHUNK_MS);
          return;
        }
      } else {
        idle += 1;
      }
      schedule(idle >= IDLE_AFTER ? IDLE_POLL_MS : POLL_MS);
    };

    void loadWebBml()
      .then((lib) => {
        if (isStopped()) return;
        libRef.current = lib;
        browser = createBrowser(lib);
        browserRef.current = browser;
        pumpTimer = setInterval(pump, PUMP_MS);
        void poll();
      })
      .catch((error: unknown) => {
        console.warn('データ放送の部品を読み込めなかった', error);
      });

    return () => {
      stopped = true;
      abort.abort();
      observer.disconnect();
      mutations.disconnect();
      if (measureFrame !== null) cancelAnimationFrame(measureFrame);
      if (pollTimer !== null) clearTimeout(pollTimer);
      if (pumpTimer !== null) clearInterval(pumpTimer);
      if (openTimer !== null) clearTimeout(openTimer);
      browserRef.current = null;
      if (browser !== null) destroyBrowser(browser);
      browser = null;
      layer.replaceChildren();
    };
  }, [sessionId, available, wanted, videoRef, stageRef, layerRef]);

  const sendKey = useCallback((key: string): boolean => {
    const browser = browserRef.current;
    const lib = libRef.current;
    if (browser === null || lib === null) return false;
    const code = lib.keyCodeToAribKey(key);
    if (code === -1) return false;
    browser.content.processKeyDown(code);
    browser.content.processKeyUp(code);
    return true;
  }, []);

  const current = state.sessionId === sessionId ? state : initialState(sessionId);
  /** toggleが押された時点の状態を読む（toggleを状態ごとに作り直さないため） */
  const stateRef = useRef(current);
  useEffect(() => {
    stateRef.current = current;
  });
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (closeTimerRef.current !== null) clearTimeout(closeTimerRef.current);
    },
    [],
  );
  const toggle = useCallback(() => {
    if (sessionId === null || !available) return;
    if (browserRef.current !== null) {
      const now = stateRef.current;
      // プレーヤーの側で閉じていた：文書は見えたままなので、dを渡さずに戻す
      if (now.dismissed) {
        setState((previous) => ({ ...previous, dismissed: false }));
        return;
      }
      sendKey('d');
      // 開いていたのに文書がdで閉じない（データ放送の中のページによる）ときは、プレーヤーの側で閉じる
      if (openOf(now)) {
        if (closeTimerRef.current !== null) clearTimeout(closeTimerRef.current);
        closeTimerRef.current = setTimeout(() => {
          closeTimerRef.current = null;
          if (bmlShowingRef.current) {
            setState((previous) =>
              previous.sessionId === sessionId ? { ...previous, dismissed: true } : previous,
            );
          }
        }, CLOSE_FALLBACK_MS);
      }
      return;
    }
    // まだ読んでいない：読み始め、文書が始まったらdを渡す
    setState((previous) => ({
      ...(previous.sessionId === sessionId ? previous : initialState(sessionId)),
      wanted: true,
      opening: true,
    }));
  }, [sessionId, available, sendKey]);

  const open = openOf(current);
  return {
    available: sessionId !== null && available,
    loading: current.wanted && !open && current.opening,
    open,
    videoStyle: current.videoStyle,
    screen: current.screen,
    toggle,
    sendKey,
  };
}
