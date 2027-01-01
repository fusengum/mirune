/**
 * 読み込んだロゴのデータを画面で描く計算。副作用なし。
 *
 * - ロゴの絵：灰色・黒・白の背景に重ねた絵（解析で作るロゴの絵と同じ背景、同じ並び）
 * - 場面の上のロゴ：録画の場面（符号化の大きさのJPEG）の画素に、ロゴのデータを重ねる
 *
 * 重ね方はロゴのデータの定義どおり、Y・Cb・Crごとに 背景 × (1 − α) ＋ ロゴの色 × α（α = 不透明度 ÷ 1000）。
 * 画面の画素（RGB）とのあいだはBT.709の狭い範囲で直す（見るためのものなので、行列の違いは気にしない）。
 *
 * @see docs/design/cm-detection.md §4.17
 * @module
 */
import { LGD_VALUES_PER_PIXEL } from '@mirune/shared/domain';

/** 読み込んだロゴのデータ */
export interface LogoPixels {
  /** ロゴの左上のx座標（符号化の画素） */
  x: number;
  /** ロゴの左上のy座標（符号化の画素） */
  y: number;
  /** ロゴの幅（画素） */
  w: number;
  /** ロゴの高さ（画素） */
  h: number;
  /** w × h × 6の値（dp_y、y、dp_cb、cb、dp_cr、cr） */
  pixels: Int16Array;
}

/** RGBAの画素（canvasのImageDataと同じ形） */
export interface RgbaImage {
  /** 幅（画素） */
  width: number;
  /** 高さ（画素） */
  height: number;
  /** RGBAの並び（1画素4バイト） */
  data: Uint8ClampedArray<ArrayBuffer>;
}

/** Y・Cb・CrまたはRGBの3つの値 */
type Triple = [number, number, number];

/** ロゴの絵の背景（8 bitのY・Cb・Cr）。灰色・黒・白（workerの`PREVIEW_BACKGROUNDS`と同じ） */
export const PICTURE_BACKGROUNDS: readonly Triple[] = [
  [126, 128, 128],
  [16, 128, 128],
  [235, 128, 128],
];
/** 絵の区切りの幅（画素） */
export const PICTURE_GAP = 2;

/**
 * ロゴのデータの値を輝度（Y）にする
 *
 * @param value ロゴのデータの値
 * @returns 8 bitのY
 */
const lgdToLuma = (value: number): number => (value * 219) / 4096 + 16;
/**
 * ロゴのデータの値を色差（Cb・Cr）にする
 *
 * @param value ロゴのデータの値
 * @returns 8 bitのCb・Cr
 */
const lgdToChroma = (value: number): number => (value * 224) / 4096 + 128;
/**
 * 値を0〜255の整数に丸める
 *
 * @param value 値
 * @returns 0〜255の整数
 */
const clamp8 = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));

/**
 * RGB（0〜255）をY・Cb・Cr（BT.709、狭い範囲）にする
 *
 * @param r 赤
 * @param g 緑
 * @param b 青
 * @returns Y・Cb・Cr
 */
export function rgbToYcc(r: number, g: number, b: number): Triple {
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return [
    16 + (219 * y) / 255,
    128 + (224 * (b - y)) / (1.8556 * 255),
    128 + (224 * (r - y)) / (1.5748 * 255),
  ];
}

/**
 * Y・Cb・Cr（BT.709、狭い範囲）をRGB（0〜255）にする
 *
 * @param y 輝度
 * @param cb 色差（青）
 * @param cr 色差（赤）
 * @returns RGB
 */
export function yccToRgb(y: number, cb: number, cr: number): Triple {
  const l = ((y - 16) * 255) / 219;
  const pb = ((cb - 128) * 255) / 224;
  const pr = ((cr - 128) * 255) / 224;
  const r = l + 1.5748 * pr;
  const b = l + 1.8556 * pb;
  const g = (l - 0.2126 * r - 0.0722 * b) / 0.7152;
  return [clamp8(r), clamp8(g), clamp8(b)];
}

/**
 * 1画素の背景（Y・Cb・Cr）に、ロゴのデータのp番目の画素を重ねる
 *
 * @param background 背景のY・Cb・Cr
 * @param pixels ロゴのデータ
 * @param p 画素の番号
 * @returns 重ねたあとのY・Cb・Cr
 */
export function blendLogoPixel(background: Triple, pixels: Int16Array, p: number): Triple {
  const out: Triple = [background[0], background[1], background[2]];
  for (let c = 0; c < 3; c += 1) {
    const dp = Math.max(0, Math.min(1000, pixels[p * LGD_VALUES_PER_PIXEL + c * 2] ?? 0)) / 1000;
    if (dp === 0) continue;
    const raw = pixels[p * LGD_VALUES_PER_PIXEL + c * 2 + 1] ?? 0;
    const logo = c === 0 ? lgdToLuma(raw) : lgdToChroma(raw);
    out[c] = (background[c] ?? 0) * (1 - dp) + logo * dp;
  }
  return out;
}

/**
 * ロゴの絵を作る。背景ごとに重ねた絵を横に並べる（間は濃い灰色）。大きさは (w × 3 ＋ 区切り) × h
 *
 * @param logo ロゴのデータ
 * @param backgrounds 背景のY・Cb・Cr
 * @returns ロゴの絵
 */
export function renderLogoPicture(
  logo: Pick<LogoPixels, 'w' | 'h' | 'pixels'>,
  backgrounds: readonly Triple[] = PICTURE_BACKGROUNDS,
): RgbaImage {
  const width = logo.w * backgrounds.length + PICTURE_GAP * (backgrounds.length - 1);
  const height = logo.h;
  const data = new Uint8ClampedArray(new ArrayBuffer(width * height * 4));
  for (let i = 0; i < width * height; i += 1) data.set([64, 64, 64, 255], i * 4);
  backgrounds.forEach((bg, k) => {
    const left = k * (logo.w + PICTURE_GAP);
    for (let y = 0; y < logo.h; y += 1) {
      for (let x = 0; x < logo.w; x += 1) {
        const [Y, Cb, Cr] = blendLogoPixel(bg, logo.pixels, y * logo.w + x);
        data.set([...yccToRgb(Y, Cb, Cr), 255], (y * width + left + x) * 4);
      }
    }
  });
  return { width, height, data };
}

/**
 * 場面の画素（符号化の大きさ）に、ロゴのデータをその位置で重ねる（はみ出す分は描かない）。`image`を書き換える
 *
 * @param image 場面の画素
 * @param logo ロゴのデータ
 */
export function overlayLogo(image: RgbaImage, logo: LogoPixels): void {
  for (let y = 0; y < logo.h; y += 1) {
    const py = logo.y + y;
    if (py < 0 || py >= image.height) continue;
    for (let x = 0; x < logo.w; x += 1) {
      const px = logo.x + x;
      if (px < 0 || px >= image.width) continue;
      const at = (py * image.width + px) * 4;
      const bg = rgbToYcc(image.data[at] ?? 0, image.data[at + 1] ?? 0, image.data[at + 2] ?? 0);
      const [Y, Cb, Cr] = blendLogoPixel(bg, logo.pixels, y * logo.w + x);
      const [r, g, b] = yccToRgb(Y, Cb, Cr);
      image.data[at] = r;
      image.data[at + 1] = g;
      image.data[at + 2] = b;
    }
  }
}

/**
 * 拡大して見せる範囲を決める。ロゴの周りに余白（ロゴの大きさの半分、16画素以上）を付け、場面の中に収める
 *
 * @param logo ロゴの位置と大きさ
 * @param frame 場面の大きさ
 * @returns 範囲（符号化の画素）
 */
export function zoomArea(
  logo: Pick<LogoPixels, 'x' | 'y' | 'w' | 'h'>,
  frame: { width: number; height: number },
): { x: number; y: number; w: number; h: number } {
  const mx = Math.max(16, Math.round(logo.w / 2));
  const my = Math.max(16, Math.round(logo.h / 2));
  const x = Math.max(0, logo.x - mx);
  const y = Math.max(0, logo.y - my);
  return {
    x,
    y,
    w: Math.max(1, Math.min(frame.width, logo.x + logo.w + mx) - x),
    h: Math.max(1, Math.min(frame.height, logo.y + logo.h + my) - y),
  };
}
