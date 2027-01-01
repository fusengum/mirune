/**
 * ロゴの範囲を、場面の画像の上で選ぶ部品（手順3）。範囲の座標は符号化の画素で扱う。
 *
 * @see docs/design/cm-detection.md §4.15
 * @module
 */
'use client';

import {
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { type PercentCrop, type PixelCrop, ReactCrop } from 'react-image-crop';
import 'react-image-crop/dist/ReactCrop.css';
import type { FrameSize, LogoRect } from '@mirune/shared/domain';
import {
  FRAME_IMAGE_ALT,
  PREVIEW_EMPTY,
  PREVIEW_TITLE,
  RECT_ARIA,
  RECT_GUIDE,
  RECT_HANDLE_ARIA,
  RECT_HOWTO_POINTER,
  RECT_HOWTO_TOUCH,
  ZOOM_LABEL,
  rectSizeText,
  zoomOptionLabel,
} from '../../../lib/cm-skip-messages';
import {
  type Box,
  type Point,
  anchorOf,
  clampZoom,
  isHandle,
  isNudgeKey,
  isRectBorderUniform,
  lumaOfRgba,
  nudgeHandle,
  nudgeRect,
  percentToRect,
  pointToCoded,
  previewStyle,
  rectAround,
  rectPercent,
  scrollShift,
} from '../../../lib/cm-skip-rect';
import styles from './CmSkip.module.css';

/** 選べる拡大の倍率 */
const ZOOMS = [1, 2, 4, 8] as const;
/** この倍率からは、画像をぼかさずに画素のまま表示する（ロゴの縁を画素で見分けられるように） */
const SHARP_ZOOM = 4;
/** 描き始めとみなす動き（CSSの画素）。押しただけでは前の範囲を消さない */
const DRAW_THRESHOLD_CSS = 4;
/** 指で押した（なぞっていない）とみなす動きの上限（CSSの画素） */
const TAP_SLOP_CSS = 8;
/** 指で押して範囲を置くときに、ここまで拡大する（スマホの幅で、置いた範囲がロゴの数倍に収まる倍率） */
const TAP_ZOOM = 4;
/** Ctrl＋ホイールの1回で変える量の上限（マウスのホイールの1刻みで約1.35倍） */
const WHEEL_DELTA_MAX = 30;

/** react-image-cropのつまみと範囲に付ける、読み上げ用のラベル */
const ARIA_LABELS = {
  cropArea: RECT_ARIA,
  nwDragHandle: RECT_HANDLE_ARIA.nw,
  nDragHandle: RECT_HANDLE_ARIA.n,
  neDragHandle: RECT_HANDLE_ARIA.ne,
  eDragHandle: RECT_HANDLE_ARIA.e,
  seDragHandle: RECT_HANDLE_ARIA.se,
  sDragHandle: RECT_HANDLE_ARIA.s,
  swDragHandle: RECT_HANDLE_ARIA.sw,
  wDragHandle: RECT_HANDLE_ARIA.w,
};

/** 指の操作。`before`は押す前の範囲（2本指に変わったら戻す） */
type Gesture =
  | { kind: 'crop'; before: LogoRect | null }
  | { kind: 'pan'; id: number; last: Point; startX: number; startY: number; moved: boolean }
  | { kind: 'pinch'; distance: number; zoom: number; anchor: Point };

const boxOf = (element: HTMLElement | null): Box => {
  const r = element?.getBoundingClientRect();
  return r === undefined
    ? { left: 0, top: 0, width: 0, height: 0 }
    : { left: r.left, top: r.top, width: r.width, height: r.height };
};

/**
 * 透かしロゴの範囲を選ぶ部品を表示する。座標は符号化の画素。
 * 範囲を描く・動かす・つまみを引く操作はreact-image-cropに任せ、画像の中の割合で受け取って符号化の画素に直す。
 * 拡大は画像の幅を広げて枠の中をスクロールする形（つまみの大きさは拡大しても変わらない）。
 * マウス：ドラッグで描く、Ctrl＋ホイールで拡大。
 * タッチ：押すとその場所を拡大して範囲を置く、2本指で拡大、範囲の外をドラッグすると表示する場所の移動
 */
export function LogoRectPicker({
  imageUrl,
  frame,
  display,
  rect,
  onChange,
  problem,
  disabled = false,
}: {
  /** 場面の画像のURL */
  imageUrl: string;
  /** 符号化の大きさ（1440×1080など） */
  frame: FrameSize;
  /** 表示の大きさ（16:9） */
  display: FrameSize;
  /** 選んでいる範囲（符号化の画素）。なければ`null` */
  rect: LogoRect | null;
  /** 範囲が変わったときに呼ばれる。`null`は範囲なし */
  onChange: (rect: LogoRect | null) => void;
  /** 「ロゴを解析する」を押せない理由（範囲がない・決まりに外れる）。なければnull */
  problem: { text: string; tone: 'plain' | 'warn' } | null;
  /** `true`のあいだは操作できない（既定は`false`） */
  disabled?: boolean;
}) {
  const [zoom, setZoom] = useState(1);
  /** マウスで描き始めてから、描き始めとみなす動きになるまでの仮の範囲（前の範囲はまだ消さない） */
  const [draft, setDraft] = useState<PercentCrop | null>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const zoomRef = useRef(1);
  const drafting = useRef(false);
  const pointers = useRef(new Map<number, Point>());
  const gesture = useRef<Gesture | null>(null);
  /** 2本指のあいだは、react-image-cropが1本目の指から出す変更を受けない */
  const ignoreCrop = useRef(false);
  // 操作の途中に読む（描き直しを待たない）
  const rectRef = useRef(rect);
  useEffect(() => {
    rectRef.current = rect;
  }, [rect]);

  /**
   * 拡大を変える。画像の中の`anchor`の場所が、画面の上の`client`の位置に来るようにスクロールする。
   *
   * @param next 新しい倍率
   * @param anchor 画像の中の基準の場所（0〜1の割合）
   * @param client 基準の場所を置く、画面の上の位置
   */
  const applyZoom = useCallback((next: number, anchor: Point, client: Point) => {
    const v = viewport.current;
    const s = stage.current;
    if (v === null || s === null) return;
    const value = clampZoom(next);
    // 描き直しを待たずに幅を変え、同じコマの中でスクロールを合わせる（指の下の絵が動かないように）
    s.style.width = `${value * 100}%`;
    if (value > 1) s.dataset.zoomed = 'true';
    else delete s.dataset.zoomed;
    const shift = scrollShift(anchor, boxOf(canvas.current), client);
    v.scrollLeft += shift.x;
    v.scrollTop += shift.y;
    zoomRef.current = value;
    setZoom(value);
  }, []);

  /**
   * ボタンで拡大する。範囲があれば範囲を、なければ今見ている場所を、枠の真ん中に置く。
   *
   * @param value 新しい倍率
   */
  const zoomTo = (value: number) => {
    const v = boxOf(viewport.current);
    const center = { x: v.left + v.width / 2, y: v.top + v.height / 2 };
    const anchor =
      rect === null
        ? anchorOf(center.x, center.y, boxOf(canvas.current))
        : { x: (rect.x + rect.w / 2) / frame.width, y: (rect.y + rect.h / 2) / frame.height };
    applyZoom(value, anchor, center);
  };

  // Ctrl＋ホイール（トラックパッドでは2本指を広げる操作）で、カーソルの場所を中心に拡大する
  useEffect(() => {
    const v = viewport.current;
    if (v === null) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      const delta = Math.max(-WHEEL_DELTA_MAX, Math.min(WHEEL_DELTA_MAX, event.deltaY));
      const client = { x: event.clientX, y: event.clientY };
      applyZoom(
        zoomRef.current * Math.exp(-delta * 0.01),
        anchorOf(client.x, client.y, boxOf(canvas.current)),
        client,
      );
    };
    v.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      v.removeEventListener('wheel', onWheel);
    };
  }, [applyZoom]);

  const midpoint = (): Point => {
    const list = [...pointers.current.values()];
    const n = Math.max(1, list.length);
    return {
      x: list.reduce((sum, p) => sum + p.x, 0) / n,
      y: list.reduce((sum, p) => sum + p.y, 0) / n,
    };
  };
  const spread = (): number => {
    const [a, b] = [...pointers.current.values()];
    return a === undefined || b === undefined ? 0 : Math.hypot(a.x - b.x, a.y - b.y);
  };

  // タッチ：react-image-cropに渡す前に受ける。範囲とつまみの上の1本指だけを渡し、ほかはここで扱う
  const onPointerDownCapture = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== 'touch') return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.current.size >= 2) {
      // 2本指：動かしかけ・引きかけを取り消して、拡大と表示する場所の移動にする
      event.stopPropagation();
      const g = gesture.current;
      if (g?.kind === 'crop') {
        ignoreCrop.current = true;
        onChange(g.before);
      }
      const mid = midpoint();
      gesture.current = {
        kind: 'pinch',
        distance: Math.max(1, spread()),
        zoom: zoomRef.current,
        anchor: anchorOf(mid.x, mid.y, boxOf(canvas.current)),
      };
      return;
    }
    const onRect = (event.target as HTMLElement).closest('.ReactCrop__crop-selection') !== null;
    if (onRect && !disabled) {
      gesture.current = { kind: 'crop', before: rect };
      return;
    }
    // 範囲の外：なぞれば表示する場所の移動、押しただけなら範囲を置く（react-image-cropには描かせない）
    event.stopPropagation();
    gesture.current = {
      kind: 'pan',
      id: event.pointerId,
      last: { x: event.clientX, y: event.clientY },
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
    };
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(event.pointerId)) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const g = gesture.current;
    const v = viewport.current;
    if (g === null || v === null) return;
    if (g.kind === 'pinch') {
      if (pointers.current.size < 2) return;
      // 指の間が広がった分だけ拡大し、2本の真ん中の下の絵が動かないように送る（真ん中が動けば、絵も一緒に動く）
      applyZoom((g.zoom * spread()) / g.distance, g.anchor, midpoint());
      return;
    }
    if (g.kind === 'pan' && g.id === event.pointerId) {
      if (!g.moved && Math.hypot(event.clientX - g.startX, event.clientY - g.startY) < TAP_SLOP_CSS)
        return;
      g.moved = true;
      v.scrollLeft -= event.clientX - g.last.x;
      v.scrollTop -= event.clientY - g.last.y;
      g.last = { x: event.clientX, y: event.clientY };
    }
  };

  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(event.pointerId)) return;
    pointers.current.delete(event.pointerId);
    const g = gesture.current;
    if (
      g?.kind === 'pan' &&
      !g.moved &&
      event.type === 'pointerup' &&
      !disabled &&
      rectRef.current === null
    ) {
      // 押しただけ：その場所を枠の真ん中にして4倍（すでにそれ以上ならそのまま）まで拡大し、
      // 見えている広さの3割の範囲を置く（1倍のままでは、指で持てる大きさの範囲がロゴよりずっと大きくなる）
      const c = boxOf(canvas.current);
      const v = boxOf(viewport.current);
      const target = Math.max(zoomRef.current, TAP_ZOOM);
      // 拡大したあとの絵の大きさ（幅は枠の幅 × 倍率、高さは今の絵の比率のまま）
      const width = v.width * target;
      const height = c.width <= 0 ? 0 : (width * c.height) / c.width;
      const visible = {
        width: width <= 0 ? frame.width : Math.min(1, v.width / width) * frame.width,
        height: height <= 0 ? frame.height : Math.min(1, v.height / height) * frame.height,
      };
      onChange(rectAround(pointToCoded(event.clientX, event.clientY, c, frame), visible, frame));
      if (target !== zoomRef.current) {
        applyZoom(target, anchorOf(event.clientX, event.clientY, c), {
          x: v.left + v.width / 2,
          y: v.top + v.height / 2,
        });
      }
    }
    const rest = [...pointers.current.entries()][0];
    if (rest === undefined) {
      gesture.current = null;
      ignoreCrop.current = false;
    } else if (g?.kind === 'pinch') {
      // 2本指から1本を離した：残った指は表示する場所の移動を続ける（押したとはみなさない）
      const [id, point] = rest;
      gesture.current = {
        kind: 'pan',
        id,
        last: point,
        startX: point.x,
        startY: point.y,
        moved: true,
      };
    }
  };

  // react-image-cropからの変更（絵の中の割合）を、符号化の画素に直して伝える
  const onCropChange = (pixel: PixelCrop, percent: PercentCrop) => {
    if (ignoreCrop.current) return;
    if (pixel.width === 0 && pixel.height === 0) {
      // 何もないところを押した（描き始め）。動くまでは前の範囲を残す
      drafting.current = true;
      setDraft(percent);
      return;
    }
    if (drafting.current) {
      if (Math.hypot(pixel.width, pixel.height) < DRAW_THRESHOLD_CSS) {
        setDraft(percent);
        return;
      }
      drafting.current = false;
      setDraft(null);
      onChange(percentToRect(percent, frame, null));
      return;
    }
    onChange(percentToRect(percent, frame, rectRef.current));
  };
  const onDragEnd = (event: globalThis.PointerEvent) => {
    drafting.current = false;
    setDraft(null);
    if (event.pointerType === 'touch') return;
    // マウスで描いた・動かしたあとは、そのまま矢印キーで細かく動かせるように範囲に合わせる（つまみに合わせていれば変えない）
    const selection = canvas.current?.querySelector<HTMLElement>('.ReactCrop__crop-selection');
    if (selection != null && !selection.contains(document.activeElement)) {
      selection.focus({ preventScroll: true });
    }
  };

  // 矢印キー：範囲に合わせていれば移動（Altで大きさ）、つまみに合わせていればその辺を動かす。
  // react-image-cropのキー操作は画面の画素で動かすので、符号化の2画素ずつ動かすために先に受ける
  const onKeyDownCapture = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || rect === null || !isNudgeKey(event.key)) return;
    const target = event.target as HTMLElement;
    const handle = target.dataset.ord;
    if (isHandle(handle)) {
      onChange(nudgeHandle(rect, handle, event.key, { shift: event.shiftKey }, frame));
    } else if (target.classList.contains('ReactCrop__crop-selection')) {
      onChange(nudgeRect(rect, event.key, { shift: event.shiftKey, alt: event.altKey }, frame));
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  const crop = useMemo<PercentCrop | undefined>(() => {
    if (draft !== null) return draft;
    if (rect === null) return undefined;
    const p = rectPercent(rect, frame);
    return { unit: '%', x: p.left, y: p.top, width: p.width, height: p.height };
  }, [draft, rect, frame]);
  const preview = rect === null ? null : previewStyle(rect, frame, display);

  return (
    <div className={styles.rectLayout}>
      <div className={styles.rectMain}>
        <p className={styles.note}>{RECT_GUIDE}</p>
        <p className={`${styles.note} ${styles.howtoPointer}`}>{RECT_HOWTO_POINTER}</p>
        <p className={`${styles.note} ${styles.howtoTouch}`}>{RECT_HOWTO_TOUCH}</p>
        <div className={styles.zoomBar}>
          <span id="cm-zoom-label">{ZOOM_LABEL}</span>
          <div className={styles.zoomGroup} role="group" aria-labelledby="cm-zoom-label">
            {ZOOMS.map((value) => (
              <button
                key={value}
                type="button"
                className={styles.zoomButton}
                aria-pressed={Math.abs(zoom - value) < 0.01}
                onClick={() => {
                  zoomTo(value);
                }}
              >
                {zoomOptionLabel(value)}
              </button>
            ))}
          </div>
        </div>
        <div
          className={styles.viewport}
          ref={viewport}
          onPointerDownCapture={onPointerDownCapture}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
        >
          {/* stageは拡大した絵の幅と、絵の周りの余白（拡大しているときのみ）。canvasは絵そのもの（座標の基準） */}
          <div
            ref={stage}
            className={styles.stage}
            data-zoomed={zoom > 1 ? 'true' : undefined}
            style={{ width: `${zoom * 100}%` }}
          >
            <div
              ref={canvas}
              className={styles.canvas}
              data-sharp={zoom >= SHARP_ZOOM ? 'true' : undefined}
              onKeyDownCapture={onKeyDownCapture}
            >
              <ReactCrop
                {...(crop === undefined ? {} : { crop })}
                onChange={onCropChange}
                onDragEnd={onDragEnd}
                disabled={disabled}
                ariaLabels={ARIA_LABELS}
              >
                {/* eslint-disable-next-line @next/next/no-img-element -- 認証つきの口から配る画像 */}
                <img
                  className={styles.canvasImage}
                  src={imageUrl}
                  alt={FRAME_IMAGE_ALT}
                  draggable={false}
                />
              </ReactCrop>
            </div>
          </div>
        </div>
        {/* 大きさと理由の欄は高さを取っておく（描いている途中に下が伸び縮みすると、絵が指の下で動くため） */}
        <div className={styles.rectStatus} aria-live="polite">
          <span className={styles.rectInfo}>
            {rect === null ? '' : rectSizeText(rect.w, rect.h)}
          </span>
          {problem === null ? null : (
            <span className={styles.rectProblem} data-tone={problem.tone}>
              {problem.text}
            </span>
          )}
        </div>
      </div>
      <aside className={styles.preview} aria-label={PREVIEW_TITLE}>
        <span className={styles.previewTitle}>{PREVIEW_TITLE}</span>
        {preview === null ? (
          <p className={styles.rectInfo}>{PREVIEW_EMPTY}</p>
        ) : (
          <div
            className={styles.previewImage}
            role="img"
            aria-label={PREVIEW_TITLE}
            style={{
              aspectRatio: preview.aspectRatio,
              maxWidth: `${preview.maxWidth}px`,
              backgroundImage: `url("${imageUrl}")`,
              backgroundSize: preview.backgroundSize,
              backgroundPosition: preview.backgroundPosition,
            }}
          />
        )}
      </aside>
    </div>
  );
}

/**
 * 場面の1枚で、選んだ範囲の周りが無地かを調べる（4:3の番組の左右の黒い余白の上など）。場面の画像を一度だけ
 * 読み、範囲が変わるたびに枠の輝度を見る。読めなくても注意を出さないだけで、解析は止めない。
 *
 * @see docs/design/cm-detection.md §4.19
 * @param imageUrl 場面の画像のURL。`null`なら調べない
 * @param frame 符号化の大きさ。`null`なら調べない
 * @param rect 選んだ範囲。`null`なら調べない
 * @returns 範囲の周りが無地なら`true`。調べられなかったときは`false`
 */
export function useRectBorderUniform(
  imageUrl: string | null,
  frame: FrameSize | null,
  rect: LogoRect | null,
): boolean {
  const [pixels, setPixels] = useState<{
    url: string;
    luma: Uint8Array;
    size: FrameSize;
  } | null>(null);
  useEffect(() => {
    if (imageUrl === null) return;
    let cancelled = false;
    const image = new Image();
    image.decoding = 'async';
    image.onload = () => {
      if (cancelled) return;
      const width = image.naturalWidth;
      const height = image.naturalHeight;
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (context === null || width === 0 || height === 0) return;
      try {
        context.drawImage(image, 0, 0);
        const data = context.getImageData(0, 0, width, height);
        setPixels({ url: imageUrl, luma: lumaOfRgba(data.data), size: { width, height } });
      } catch {
        // 画像を読めなければ注意を出さない
      }
    };
    image.src = imageUrl;
    return () => {
      cancelled = true;
    };
  }, [imageUrl]);
  return useMemo(
    () =>
      pixels !== null &&
      pixels.url === imageUrl &&
      frame !== null &&
      rect !== null &&
      isRectBorderUniform(pixels.luma, pixels.size, frame, rect),
    [pixels, imageUrl, frame, rect],
  );
}
