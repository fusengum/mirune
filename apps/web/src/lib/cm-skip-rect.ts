/**
 * 透かしロゴの範囲を選ぶ操作の計算。副作用なし。
 *
 * 座標の正は符号化の画素（偶数）。画像は表示の比率（16:9）に引き伸ばして出すので、押した位置は
 * 「画像の中の割合 × 符号化の幅・高さ」で直す（横と縦で倍率が違っても1次の換算のみ）。
 * 範囲を描く・動かす・つまみを引く操作そのものは`react-image-crop`が受け持ち、画像の中の割合（%）で
 * 返してくる。ここは、その割合と符号化の画素の間の換算、キーでの細かい動かし、拡大の計算を持つ。
 *
 * @see docs/design/cm-detection.md §4.15
 * @module
 */
import {
  type FrameSize,
  LOGO_RECT_LIMITS,
  type LogoRect,
  roundLogoRect,
} from '@mirune/shared/domain';

/** 画像の中の点 */
export interface Point {
  /** 横の位置 */
  x: number;
  /** 縦の位置 */
  y: number;
}

/** 画面の上の画像の位置と大きさ（`getBoundingClientRect`） */
export interface Box {
  /** 左端の位置（画面の画素） */
  left: number;
  /** 上端の位置（画面の画素） */
  top: number;
  /** 幅（画面の画素） */
  width: number;
  /** 高さ（画面の画素） */
  height: number;
}

/** つまみ（角と辺）。`react-image-crop`の`data-ord`と同じ名前 */
export type Handle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
/** つまみの名前の一覧 */
const HANDLES: readonly string[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
/**
 * 文字列がつまみの名前か判定する
 *
 * @param value 調べる文字列
 * @returns つまみの名前ならtrue
 */
export const isHandle = (value: string | undefined): value is Handle =>
  value !== undefined && HANDLES.includes(value);

/** 映像の端から空ける画素（背景を取る1画素の枠が映像に収まり、偶数に丸めても外れない） */
export const RECT_EDGE_MARGIN = 2;
/** 矢印キーで動かす画素（偶数に丸めるため、これより小さくは動かない） */
export const NUDGE_STEP = 2;
/** Shiftを押しながら矢印キーで動かす画素 */
export const NUDGE_STEP_LARGE = 10;

/**
 * 値を範囲に収める
 *
 * @param value 値
 * @param min 下限
 * @param max 上限
 * @returns 収めた値
 */
const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

/**
 * 値を偶数に切り捨てる
 *
 * @param value 値
 * @returns 偶数
 */
const toEvenDown = (value: number): number => Math.floor(value / 2) * 2;
/**
 * 値を偶数に丸める
 *
 * @param value 値
 * @returns 偶数
 */
const toEven = (value: number): number => Math.round(value / 2) * 2;

/**
 * 画面の座標を符号化の画素に直す（画像の外は画像の端に寄せる）
 *
 * @param clientX 画面のx座標
 * @param clientY 画面のy座標
 * @param box 画面の上の画像の位置と大きさ
 * @param frame 符号化の大きさ
 * @returns 符号化の画素での位置
 */
export function pointToCoded(clientX: number, clientY: number, box: Box, frame: FrameSize): Point {
  const fx = box.width <= 0 ? 0 : (clientX - box.left) / box.width;
  const fy = box.height <= 0 ? 0 : (clientY - box.top) / box.height;
  return { x: clamp(fx, 0, 1) * frame.width, y: clamp(fy, 0, 1) * frame.height };
}

/**
 * 範囲を映像の内側（端から2画素）に収め、偶数に丸める。大きさが映像を超えるときは映像に合わせる
 *
 * @param rect 範囲
 * @param frame 符号化の大きさ
 * @returns 収めた範囲
 */
export function fitRect(rect: LogoRect, frame: FrameSize): LogoRect {
  // 映像の大きさは偶数（1440×1080、1920×1080）なので、端からの余白を引いても偶数のまま
  const maxW = toEvenDown(frame.width - RECT_EDGE_MARGIN * 2);
  const maxH = toEvenDown(frame.height - RECT_EDGE_MARGIN * 2);
  const rounded = roundLogoRect(rect);
  const w = clamp(rounded.w, 0, maxW);
  const h = clamp(rounded.h, 0, maxH);
  return {
    x: clamp(rounded.x, RECT_EDGE_MARGIN, toEvenDown(frame.width - RECT_EDGE_MARGIN - w)),
    y: clamp(rounded.y, RECT_EDGE_MARGIN, toEvenDown(frame.height - RECT_EDGE_MARGIN - h)),
    w,
    h,
  };
}

/**
 * 2つの点（ドラッグの始めと今）を囲む範囲を作る
 *
 * @param a ドラッグの始めの点
 * @param b ドラッグの今の点
 * @param frame 符号化の大きさ
 * @returns 範囲
 */
export function rectFromPoints(a: Point, b: Point, frame: FrameSize): LogoRect {
  const left = clamp(Math.min(a.x, b.x), RECT_EDGE_MARGIN, frame.width - RECT_EDGE_MARGIN);
  const right = clamp(Math.max(a.x, b.x), RECT_EDGE_MARGIN, frame.width - RECT_EDGE_MARGIN);
  const top = clamp(Math.min(a.y, b.y), RECT_EDGE_MARGIN, frame.height - RECT_EDGE_MARGIN);
  const bottom = clamp(Math.max(a.y, b.y), RECT_EDGE_MARGIN, frame.height - RECT_EDGE_MARGIN);
  return fitRect({ x: left, y: top, w: right - left, h: bottom - top }, frame);
}

/**
 * 範囲を動かす（大きさは変えず、映像の内側に収める）
 *
 * @param rect 範囲
 * @param dx 横に動かす画素
 * @param dy 縦に動かす画素
 * @param frame 符号化の大きさ
 * @returns 動かした範囲
 */
export function moveRect(rect: LogoRect, dx: number, dy: number, frame: FrameSize): LogoRect {
  return fitRect({ ...rect, x: rect.x + dx, y: rect.y + dy }, frame);
}

/** 範囲を動かす矢印キー */
export type NudgeKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown';
/**
 * キーが範囲を動かす矢印キーか判定する
 *
 * @param key `KeyboardEvent.key`
 * @returns 矢印キーならtrue
 */
export const isNudgeKey = (key: string): key is NudgeKey =>
  key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown';

/**
 * 矢印キーで範囲を動かす（Shiftで10画素）。Altを押しながらなら幅（左右）と高さ（上下）を変える
 *
 * @param rect 範囲
 * @param key 押した矢印キー
 * @param modifiers 押している修飾キー
 * @param frame 符号化の大きさ
 * @returns 動かした範囲
 */
export function nudgeRect(
  rect: LogoRect,
  key: NudgeKey,
  modifiers: { shift: boolean; alt: boolean },
  frame: FrameSize,
): LogoRect {
  const step = modifiers.shift ? NUDGE_STEP_LARGE : NUDGE_STEP;
  const dx = key === 'ArrowLeft' ? -step : key === 'ArrowRight' ? step : 0;
  const dy = key === 'ArrowUp' ? -step : key === 'ArrowDown' ? step : 0;
  if (modifiers.alt) {
    return fitRect({ ...rect, w: Math.max(0, rect.w + dx), h: Math.max(0, rect.h + dy) }, frame);
  }
  return moveRect(rect, dx, dy, frame);
}

/**
 * つまみに合わせた矢印キーで、そのつまみの辺だけを動かす（Shiftで10画素）。反対側の辺は動かさない
 *
 * @param rect 範囲
 * @param handle 選んでいるつまみ
 * @param key 押した矢印キー
 * @param modifiers 押している修飾キー
 * @param frame 符号化の大きさ
 * @returns 動かした範囲
 */
export function nudgeHandle(
  rect: LogoRect,
  handle: Handle,
  key: NudgeKey,
  modifiers: { shift: boolean },
  frame: FrameSize,
): LogoRect {
  const step = modifiers.shift ? NUDGE_STEP_LARGE : NUDGE_STEP;
  const dx = key === 'ArrowLeft' ? -step : key === 'ArrowRight' ? step : 0;
  const dy = key === 'ArrowUp' ? -step : key === 'ArrowDown' ? step : 0;
  let left = rect.x;
  let right = rect.x + rect.w;
  let top = rect.y;
  let bottom = rect.y + rect.h;
  // 反対側の辺を越えない（越えると、押し続けたときに範囲が裏返って広がる）
  if (handle.includes('w')) left = Math.min(left + dx, right);
  if (handle.includes('e')) right = Math.max(right + dx, left);
  if (handle.includes('n')) top = Math.min(top + dy, bottom);
  if (handle.includes('s')) bottom = Math.max(bottom + dy, top);
  return rectFromPoints({ x: left, y: top }, { x: right, y: bottom }, frame);
}

/** 画像の中の割合（0〜100 %）での範囲。`react-image-crop`の`PercentCrop`と同じ形 */
export interface PercentBox {
  /** 左端（%） */
  x: number;
  /** 上端（%） */
  y: number;
  /** 幅（%） */
  width: number;
  /** 高さ（%） */
  height: number;
}

/**
 * `react-image-crop`が返す割合の範囲を、符号化の画素に直す（映像の内側に収め、偶数に丸める）。
 * 大きさが今の範囲と同じなら「動かしている」とみなし、大きさを変えずに位置だけを丸める。
 * そうでなければ4つの辺を別々に丸める（つまみを引いているとき、反対側の辺が丸めで揺れないように）
 *
 * @param box 割合の範囲
 * @param frame 符号化の大きさ
 * @param current 今の範囲。まだなければnull
 * @returns 符号化の画素での範囲
 */
export function percentToRect(
  box: PercentBox,
  frame: FrameSize,
  current: LogoRect | null,
): LogoRect {
  const x = (box.x / 100) * frame.width;
  const y = (box.y / 100) * frame.height;
  const w = (box.width / 100) * frame.width;
  const h = (box.height / 100) * frame.height;
  if (current !== null && Math.abs(w - current.w) < 0.01 && Math.abs(h - current.h) < 0.01) {
    return fitRect({ x, y, w: current.w, h: current.h }, frame);
  }
  const left = toEven(x);
  const top = toEven(y);
  return rectFromPoints({ x: left, y: top }, { x: toEven(x + w), y: toEven(y + h) }, frame);
}

/** 拡大の下限（倍） */
export const ZOOM_MIN = 1;
/** 拡大の上限（倍）。8倍は、スマホの幅でも符号化の2画素が指で合わせられる大きさ（約4px）になる倍率 */
export const ZOOM_MAX = 8;
/**
 * 拡大の倍率を範囲に収める
 *
 * @param zoom 倍率
 * @returns 収めた倍率
 */
export const clampZoom = (zoom: number): number => clamp(zoom, ZOOM_MIN, ZOOM_MAX);

/**
 * 画面の上の点が、画像の中のどの割合（0〜1）の場所か求める。拡大の前に、動かしたくない場所を覚える
 *
 * @param clientX 画面のx座標
 * @param clientY 画面のy座標
 * @param box 画面の上の画像の位置と大きさ
 * @returns 画像の中の割合
 */
export function anchorOf(clientX: number, clientY: number, box: Box): Point {
  return {
    x: box.width <= 0 ? 0.5 : clamp((clientX - box.left) / box.width, 0, 1),
    y: box.height <= 0 ? 0.5 : clamp((clientY - box.top) / box.height, 0, 1),
  };
}

/**
 * 拡大のあと、覚えた場所を画面の上の点に戻すために、スクロールを足す量を求める
 *
 * @param anchor 覚えた場所（画像の中の割合）
 * @param box 拡大したあとの画像の位置と大きさ
 * @param client 戻したい画面の上の点
 * @returns 足すスクロールの量
 */
export function scrollShift(anchor: Point, box: Box, client: Point): Point {
  return {
    x: box.left + anchor.x * box.width - client.x,
    y: box.top + anchor.y * box.height - client.y,
  };
}

/** 押した場所に置く範囲の、見えている広さに対する割合（指でつまみを引ける大きさになる） */
export const TAP_RECT_RATIO = 0.3;

/**
 * 押した場所を真ん中にした範囲を作る（タッチで、まだ範囲がないとき）。大きさは見えている広さの3割で、
 * 決まりの大きさ（16〜320×200）に収める。拡大しているほど小さくなる
 *
 * @param center 押した場所（符号化の画素）
 * @param visible 見えている広さ（符号化の画素）
 * @param frame 符号化の大きさ
 * @returns 範囲
 */
export function rectAround(
  center: Point,
  visible: { width: number; height: number },
  frame: FrameSize,
): LogoRect {
  const w = toEven(
    clamp(visible.width * TAP_RECT_RATIO, LOGO_RECT_LIMITS.minSize, LOGO_RECT_LIMITS.maxWidth),
  );
  const h = toEven(
    clamp(visible.height * TAP_RECT_RATIO, LOGO_RECT_LIMITS.minSize, LOGO_RECT_LIMITS.maxHeight),
  );
  return fitRect({ x: center.x - w / 2, y: center.y - h / 2, w, h }, frame);
}

/**
 * 範囲を表示の割合（0〜100 %）にする。画像の上に重ねて描くときに使う
 *
 * @param rect 範囲
 * @param frame 符号化の大きさ
 * @returns 割合の範囲
 */
export function rectPercent(
  rect: LogoRect,
  frame: FrameSize,
): { left: number; top: number; width: number; height: number } {
  return {
    left: (rect.x / frame.width) * 100,
    top: (rect.y / frame.height) * 100,
    width: (rect.w / frame.width) * 100,
    height: (rect.h / frame.height) * 100,
  };
}

/** 見本の拡大の上限（映像の画素の何倍まで）。枠の幅が足りなければ枠に合わせて小さくする */
export const PREVIEW_MAX_SCALE = 4;

/**
 * 見本（範囲を拡大した画像）のスタイルを求める。同じ場面の画像を`background`で切り出す（画像を作り直さない）。
 * 大きさは枠の幅に合わせ、上限は表示の画素の4倍。比率は表示の比率（16:9に引き伸ばしたもの）
 *
 * @param rect 範囲
 * @param frame 符号化の大きさ
 * @param display 表示の大きさ
 * @returns 見本に当てるスタイル
 */
export function previewStyle(
  rect: LogoRect,
  frame: FrameSize,
  display: FrameSize,
): {
  aspectRatio: string;
  maxWidth: number;
  backgroundSize: string;
  backgroundPosition: string;
} {
  const displayW = (rect.w * display.width) / frame.width;
  const displayH = (rect.h * display.height) / frame.height;
  const pos = (offset: number, size: number, whole: number): number =>
    whole - size <= 0 ? 0 : (offset / (whole - size)) * 100;
  return {
    aspectRatio: `${Math.max(1, Math.round(displayW))} / ${Math.max(1, Math.round(displayH))}`,
    maxWidth: Math.round(displayW * PREVIEW_MAX_SCALE),
    backgroundSize: `${(frame.width / Math.max(1, rect.w)) * 100}% ${(frame.height / Math.max(1, rect.h)) * 100}%`,
    backgroundPosition: `${pos(rect.x, rect.w, frame.width)}% ${pos(rect.y, rect.h, frame.height)}%`,
  };
}

/** 枠が無地とみなす輝度の広がりの上限（0〜255） */
export const RECT_UNIFORM_SPREAD = 12;

/**
 * 場面の1枚で、範囲の1画素外側の枠が無地か判定する。解析が使う「周りが単色の場面」と同じ見方で、
 * 枠の輝度の広がりが{@link RECT_UNIFORM_SPREAD}以下なら無地とする。JPEGの崩れでロゴの縁がにじむので、
 * 輝度を並べた上下5 %を除いた幅で見る
 *
 * @param luma 場面の画像の輝度（0〜255、行の順）
 * @param image 画像の大きさ
 * @param frame 符号化の大きさ（範囲の座標の正。画像が同じ大きさでなければ割合で直す）
 * @param rect 範囲
 * @returns 無地ならtrue
 * @see docs/design/cm-detection.md §4.19
 */
export function isRectBorderUniform(
  luma: Uint8Array | Uint8ClampedArray,
  image: FrameSize,
  frame: FrameSize,
  rect: LogoRect,
): boolean {
  const sx = image.width / frame.width;
  const sy = image.height / frame.height;
  const x0 = Math.floor((rect.x - 1) * sx);
  const y0 = Math.floor((rect.y - 1) * sy);
  const x1 = Math.ceil((rect.x + rect.w) * sx);
  const y1 = Math.ceil((rect.y + rect.h) * sy);
  if (x0 < 0 || y0 < 0 || x1 >= image.width || y1 >= image.height || x1 <= x0 || y1 <= y0) {
    return false;
  }
  const values: number[] = [];
  const at = (x: number, y: number) => luma[y * image.width + x] ?? 0;
  for (let x = x0; x <= x1; x += 1) values.push(at(x, y0), at(x, y1));
  for (let y = y0 + 1; y < y1; y += 1) values.push(at(x0, y), at(x1, y));
  values.sort((a, b) => a - b);
  const trim = Math.floor(values.length * 0.05);
  const low = values[trim] ?? 0;
  const high = values[values.length - 1 - trim] ?? 0;
  return high - low <= RECT_UNIFORM_SPREAD;
}

/**
 * RGBA（canvasの`getImageData`）から輝度（BT.709、0〜255）を作る
 *
 * @param rgba RGBAの並び
 * @returns 画素ごとの輝度
 */
export function lumaOfRgba(rgba: Uint8ClampedArray): Uint8Array {
  const luma = new Uint8Array(rgba.length / 4);
  for (let i = 0; i < luma.length; i += 1) {
    const r = rgba[i * 4] ?? 0;
    const g = rgba[i * 4 + 1] ?? 0;
    const b = rgba[i * 4 + 2] ?? 0;
    luma[i] = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
  }
  return luma;
}
