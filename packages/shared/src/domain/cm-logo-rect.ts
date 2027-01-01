/**
 * 透かしロゴの矩形の決まりと座標の換算。webとworkerで共有する。副作用なし。
 *
 *  - 座標は符号化された映像の画素（地デジの多くは1440×1080、BSの多くは1920×1080）。画面は表示の比率（16:9）で描くので、
 *    表示の画素から直す（1440×1080の放送は横を0.75倍）
 *  - x・y・w・hは偶数に丸める（色差の間引きに合わせる）
 *  - 1画素外側の枠（背景の値を取るところ）が映像の中に収まる
 *  - w・hは16以上、wは320以下、hは200以下（.lgdは最大約770 KB）
 *
 * @see docs/design/cm-detection.md §4.3
 * @see docs/design/cm-detection.md §4.10
 * @module
 */

/** ロゴの矩形 */
export interface LogoRect {
  /** 左上の横位置（画素） */
  x: number;
  /** 左上の縦位置（画素） */
  y: number;
  /** 幅（画素） */
  w: number;
  /** 高さ（画素） */
  h: number;
}

/** 映像の大きさ */
export interface FrameSize {
  /** 幅（画素） */
  width: number;
  /** 高さ（画素） */
  height: number;
}

/** 矩形の大きさの限度（画素） */
export const LOGO_RECT_LIMITS = { minSize: 16, maxWidth: 320, maxHeight: 200 } as const;

/**
 * 偶数に丸める。半分は大きい方へ丸める。
 *
 * @param value 値
 * @returns 偶数に丸めた値
 */
const toEven = (value: number): number => Math.round(value / 2) * 2;

/**
 * 矩形の値をすべて偶数に丸める。
 *
 * @param rect 矩形
 * @returns 偶数に丸めた矩形
 */
export function roundLogoRect(rect: LogoRect): LogoRect {
  return { x: toEven(rect.x), y: toEven(rect.y), w: toEven(rect.w), h: toEven(rect.h) };
}

/**
 * 矩形が決まりに合わない理由。not_even：偶数でない、too_small：小さすぎる、too_large：大きすぎる、
 * outside：映像の中に収まらない
 */
export type LogoRectProblem = 'not_even' | 'too_small' | 'too_large' | 'outside';

/**
 * 矩形が決まりに合うか確かめる。画面は理由ごとに文を出し、「解析する」を押せなくする。
 *
 * @param rect 符号化の画素の矩形
 * @param frame 符号化の映像の大きさ
 * @returns 合わない理由。合えばnull
 */
export function checkLogoRect(rect: LogoRect, frame: FrameSize): LogoRectProblem | null {
  const values = [rect.x, rect.y, rect.w, rect.h];
  if (values.some((value) => !Number.isInteger(value) || value % 2 !== 0)) return 'not_even';
  if (rect.w < LOGO_RECT_LIMITS.minSize || rect.h < LOGO_RECT_LIMITS.minSize) return 'too_small';
  if (rect.w > LOGO_RECT_LIMITS.maxWidth || rect.h > LOGO_RECT_LIMITS.maxHeight) return 'too_large';
  if (
    rect.x < 1 ||
    rect.y < 1 ||
    rect.x + rect.w > frame.width - 1 ||
    rect.y + rect.h > frame.height - 1
  ) {
    return 'outside';
  }
  return null;
}

/**
 * 符号化の大きさから、表示する大きさを求める。16:9で、高さはそのまま。
 *
 * @param coded 符号化の映像の大きさ
 * @returns 表示する大きさ
 */
export function displaySizeOf(coded: FrameSize): FrameSize {
  return { width: Math.round((coded.height * 16) / 9), height: coded.height };
}

/**
 * 表示の画素の矩形を、符号化の画素に直して偶数に丸める。
 *
 * @param rect 表示の画素の矩形
 * @param coded 符号化の映像の大きさ
 * @param display 表示する大きさ
 * @returns 符号化の画素の矩形
 */
export function displayToCoded(rect: LogoRect, coded: FrameSize, display: FrameSize): LogoRect {
  const sx = coded.width / display.width;
  const sy = coded.height / display.height;
  return roundLogoRect({ x: rect.x * sx, y: rect.y * sy, w: rect.w * sx, h: rect.h * sy });
}

/**
 * 符号化の画素の矩形を、表示の画素に直す。画面で描くときに使い、丸めない。
 *
 * @param rect 符号化の画素の矩形
 * @param coded 符号化の映像の大きさ
 * @param display 表示する大きさ
 * @returns 表示の画素の矩形
 */
export function codedToDisplay(rect: LogoRect, coded: FrameSize, display: FrameSize): LogoRect {
  const sx = display.width / coded.width;
  const sy = display.height / coded.height;
  return { x: rect.x * sx, y: rect.y * sy, w: rect.w * sx, h: rect.h * sy };
}
