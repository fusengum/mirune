/**
 * 既存のロゴのデータの読み込み。webとworkerで共有する。副作用なし。
 *
 * 読める形（どれも画素はMakKiのLOGO_PIXEL、AviUtlの尺度。ヘッダーの違いのみ）：
 *
 *   ver0.1（MakKi、AviUtlの「ロゴ解析」。.lgd・ロゴデータパック .ldp）
 *     0   28  「<logo data file ver0.1>」のあと0
 *     28   4  ロゴの数（ビッグエンディアン）
 *     ロゴごとに 名前32バイト、x・y・h・w・fi・fo・st・ed（16 bit、リトルエンディアン）、画素 12 × w × h
 *   ver0.2（rigayaの透過性ロゴ SIMD版。.lgd2・.ldp2）
 *     ロゴごとのヘッダーが512バイト（名前256バイト、同じ8つの値、auto_fade・auto_nr、予備238バイト）
 *   Amatsukaze（ver0.1のロゴ1つのあとに拡張ヘッダー540バイトと浮動小数の係数）
 *     拡張ヘッダー：magic 0x12345、version、w、h、logUVx、logUVy、imgw、imgh、imgx、imgy（32 bit、リトルエンディアン）、
 *     名前255バイト、serviceId（位置296）、予備
 *
 * 書き出すのはMiruneの形（ver0.1、ロゴ1つ。cm-lgd.ts）。名前・フェード・開始と終了・Amatsukazeの係数は捨てる。
 *
 * @see docs/design/cm-detection.md §4.17
 * @module
 */
import { LGD_VALUES_PER_PIXEL, type LgdLogo } from './cm-lgd';
import type { FrameSize, LogoRect } from './cm-logo-rect';

/** 受け付けるファイルの大きさの上限（ロゴデータパックに多くの局が入っていても収まる大きさ） */
export const LOGO_FILE_MAX_BYTES = 16 * 1024 * 1024;
/** 1つのファイルから読むロゴの数の上限 */
export const LOGO_FILE_MAX_LOGOS = 100;
/** 読み込めるロゴの大きさの上限（画面の隅の透かしロゴとして十分な大きさ。.lgdは最大約2.7 MB） */
export const IMPORTED_LOGO_LIMITS = { maxWidth: 640, maxHeight: 360 } as const;
/** ロゴとして読める画素（輝度の不透明度0.05以上）の下限。解析の「有効な画素」と同じ */
const OPAQUE_MIN_DP = 50;
const OPAQUE_PIXELS_MIN = 8;
/** 不透明度の範囲（AviUtlのロゴ解析が書く範囲。外れる画素は0にする） */
const DP_MAX = 0x3fff;

const FILE_HEADER_SIZE = 32;
const SIGNATURE_PREFIX = '<logo data file ver0.';
const V1_NAME_SIZE = 32;
const V2_NAME_SIZE = 256;
const V2_HEADER_SIZE = 512;
const FIELDS_SIZE = 2 * 8;
const AMATSUKAZE_MAGIC = 0x12345;
const AMATSUKAZE_HEADER_SIZE = 540;
const AMATSUKAZE_SERVICE_ID_AT = 296;
const AMATSUKAZE_MAX_LOG_UV = 2;
const FRAME_MAX = 8192;

/** ヘッダーの形式。v1はver0.1、v2はver0.2 */
export type LogoFileVersion = 'v1' | 'v2';

/** ファイルの種類（画面の「対応している形式」の言い方に合わせる） */
export type LogoFileKind = 'lgd' | 'lgd2' | 'ldp' | 'ldp2' | 'amatsukaze';

/** 読み込んだロゴが使えない理由。too_large：大きすぎる、no_logo：ロゴとして読める画素が少なすぎる */
export type ImportedLogoProblem = 'too_large' | 'no_logo';

/** ファイルから読み込んだロゴ1つ分 */
export interface ImportedLogo {
  /** ファイルの中の順番（0から） */
  index: number;
  /** 表示のための名前（Shift_JISかUTF-8。読めない文字は置き換える） */
  name: string;
  /** ロゴの左上の横位置（画素） */
  x: number;
  /** ロゴの左上の縦位置（画素） */
  y: number;
  /** 幅（画素） */
  w: number;
  /** 高さ（画素） */
  h: number;
  /** w × h × 6の値（dp_y、y、dp_cb、cb、dp_cr、cr） */
  pixels: Int16Array;
  /** 輝度の不透明度が0.05以上の画素の数 */
  opaquePixels: number;
  /** 使えない理由。使えればnull */
  problem: ImportedLogoProblem | null;
}

/** 読んだロゴのデータのファイル */
export interface LogoFileInfo {
  /** ヘッダーの形式 */
  version: LogoFileVersion;
  /** ファイルの種類 */
  kind: LogoFileKind;
  /** ヘッダーにあるロゴの数 */
  declared: number;
  /** 読めたロゴ */
  logos: ImportedLogo[];
  /** ファイルが途中で切れていて、読めなかったロゴがある */
  truncated: boolean;
  /** Amatsukazeのデータなら、解析した映像の大きさと局のサービスID */
  amatsukaze: { frame: FrameSize; serviceId: number | null } | null;
}

/** ロゴのデータのファイルを読めなかった理由 */
export type LogoFileError =
  /** 大きすぎる */
  | 'file_too_large'
  /** ロゴのデータの形ではない */
  | 'not_logo_file'
  /** ロゴが1つも入っていない */
  | 'empty'
  /** ロゴの数が多すぎる */
  | 'too_many_logos'
  /** 壊れている（1つ目のロゴから読めない） */
  | 'broken';

/** ロゴのデータのファイルを読んだ結果 */
export type LogoFileParseResult =
  { ok: true; file: LogoFileInfo } | { ok: false; error: LogoFileError };

/**
 * 名前を読む。UTF-8として正しければUTF-8、そうでなければShift_JISとして読む。
 *
 * @param bytes 名前のバイト列（終端の0までを使う）
 * @returns 表示用の名前
 */
function decodeName(bytes: Uint8Array): string {
  const nul = bytes.indexOf(0);
  const raw = bytes.subarray(0, nul < 0 ? bytes.length : nul);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    try {
      text = new TextDecoder('shift_jis').decode(raw);
    } catch {
      text = String.fromCharCode(...raw);
    }
  }
  // 制御文字は外し、長すぎる名前は切る（表示にのみ使う）
  // eslint-disable-next-line no-control-regex -- 制御文字を外す
  return Array.from(text.replace(/[\u0000-\u001f\u007f]/g, '').trim())
    .slice(0, 64)
    .join('');
}

const countOpaque = (pixels: Int16Array): number => {
  let count = 0;
  for (let i = 0; i < pixels.length; i += LGD_VALUES_PER_PIXEL) {
    if ((pixels[i] ?? 0) >= OPAQUE_MIN_DP) count += 1;
  }
  return count;
};

/**
 * ファイルの種類を決める。
 *
 * @param version ヘッダーの形式
 * @param declared ヘッダーにあるロゴの数
 * @param amatsukaze Amatsukazeの拡張ヘッダーがあるか
 * @returns ファイルの種類
 */
export function logoFileKind(
  version: LogoFileVersion,
  declared: number,
  amatsukaze: boolean,
): LogoFileKind {
  if (amatsukaze) return 'amatsukaze';
  if (version === 'v2') return declared > 1 ? 'ldp2' : 'lgd2';
  return declared > 1 ? 'ldp' : 'lgd';
}

/**
 * ロゴのデータのファイルを読む。壊れたロゴは読まず（切れていればtruncated）、途中までに読めたロゴを返す。
 *
 * @param bytes ファイルの中身
 * @returns 読んだ結果。読めなければ理由
 */
export function parseLogoFile(bytes: Uint8Array): LogoFileParseResult {
  if (bytes.length > LOGO_FILE_MAX_BYTES) return { ok: false, error: 'file_too_large' };
  if (bytes.length < FILE_HEADER_SIZE) return { ok: false, error: 'not_logo_file' };
  const signature = String.fromCharCode(...bytes.subarray(0, SIGNATURE_PREFIX.length + 1));
  const version: LogoFileVersion | null =
    signature === `${SIGNATURE_PREFIX}1`
      ? 'v1'
      : signature === `${SIGNATURE_PREFIX}2`
        ? 'v2'
        : null;
  if (version === null) return { ok: false, error: 'not_logo_file' };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const declared = view.getUint32(28, false);
  if (declared === 0) return { ok: false, error: 'empty' };
  if (declared > LOGO_FILE_MAX_LOGOS) return { ok: false, error: 'too_many_logos' };

  const nameSize = version === 'v1' ? V1_NAME_SIZE : V2_NAME_SIZE;
  const headerSize = version === 'v1' ? V1_NAME_SIZE + FIELDS_SIZE : V2_HEADER_SIZE;
  const logos: ImportedLogo[] = [];
  let at = FILE_HEADER_SIZE;
  let truncated = false;
  for (let index = 0; index < declared; index += 1) {
    if (bytes.length - at < headerSize) {
      truncated = true;
      break;
    }
    const name = decodeName(bytes.subarray(at, at + nameSize));
    const field = (n: number) => view.getInt16(at + nameSize + n * 2, true);
    const [x, y, h, w] = [field(0), field(1), field(2), field(3)];
    if (w <= 0 || h <= 0) {
      // 大きさが読めなければ、続くロゴの位置も分からない
      truncated = true;
      break;
    }
    const count = w * h * LGD_VALUES_PER_PIXEL;
    const start = at + headerSize;
    if (bytes.length - start < count * 2) {
      truncated = true;
      break;
    }
    const pixels = new Int16Array(count);
    for (let i = 0; i < count; i += 1) pixels[i] = view.getInt16(start + i * 2, true);
    const opaquePixels = countOpaque(pixels);
    const problem: ImportedLogoProblem | null =
      w > IMPORTED_LOGO_LIMITS.maxWidth || h > IMPORTED_LOGO_LIMITS.maxHeight
        ? 'too_large'
        : opaquePixels < OPAQUE_PIXELS_MIN
          ? 'no_logo'
          : null;
    logos.push({ index, name, x, y, w, h, pixels, opaquePixels, problem });
    at = start + count * 2;
  }
  if (logos.length === 0) return { ok: false, error: 'broken' };

  const amatsukaze = version === 'v1' && declared === 1 ? readAmatsukaze(view, at, logos) : null;
  return {
    ok: true,
    file: {
      version,
      kind: logoFileKind(version, declared, amatsukaze !== null),
      declared,
      logos,
      truncated,
      amatsukaze,
    },
  };
}

/**
 * Amatsukazeの拡張ヘッダーを読む。
 *
 * @param view ファイル全体のDataView
 * @param at 拡張ヘッダーの位置（ロゴ1つ分の直後）
 * @param logos 読んだロゴ
 * @returns 解析した映像の大きさと局のサービスID。形が合わなければnull（ふつうのver0.1として扱う）
 */
function readAmatsukaze(
  view: DataView,
  at: number,
  logos: ImportedLogo[],
): LogoFileInfo['amatsukaze'] {
  const logo = logos[0];
  if (logo === undefined || view.byteLength - at < AMATSUKAZE_HEADER_SIZE) return null;
  const int = (n: number) => view.getInt32(at + n * 4, true);
  if (int(0) !== AMATSUKAZE_MAGIC || int(1) < 1) return null;
  const [w, h, logUVx, logUVy, imgw, imgh] = [int(2), int(3), int(4), int(5), int(6), int(7)];
  if (w !== logo.w || h !== logo.h) return null;
  if (logUVx < 0 || logUVx > AMATSUKAZE_MAX_LOG_UV || logUVy < 0 || logUVy > AMATSUKAZE_MAX_LOG_UV)
    return null;
  if (imgw <= 0 || imgh <= 0 || imgw > FRAME_MAX || imgh > FRAME_MAX) return null;
  const serviceId = view.getInt32(at + AMATSUKAZE_SERVICE_ID_AT, true);
  return {
    frame: { width: imgw, height: imgh },
    serviceId: serviceId > 0 && serviceId <= 0xffff ? serviceId : null,
  };
}

/** 読み込んだロゴがこの局の録画に合わない理由 */
export type ImportedLogoFitProblem =
  /** 解析した映像の大きさ（Amatsukazeのデータのみ分かる）が、この局の録画と違う */
  | 'other_resolution'
  /** ロゴの位置と大きさが、この局の録画の映像の中に収まらない */
  | 'outside';

/**
 * 読み込んだロゴが、この局の録画（符号化の大きさ）に合うか確かめる。
 *
 * @param logo ロゴの位置と大きさ
 * @param frame この局の録画の映像の大きさ
 * @param sourceFrame ロゴを解析した映像の大きさ。分からなければnull
 * @returns 合わない理由。合えばnull
 */
export function checkImportedLogoFit(
  logo: LogoRect,
  frame: FrameSize,
  sourceFrame: FrameSize | null,
): ImportedLogoFitProblem | null {
  if (
    sourceFrame !== null &&
    (sourceFrame.width !== frame.width || sourceFrame.height !== frame.height)
  ) {
    return 'other_resolution';
  }
  if (logo.x < 0 || logo.y < 0 || logo.x + logo.w > frame.width || logo.y + logo.h > frame.height)
    return 'outside';
  return null;
}

/**
 * Miruneの形（ver0.1、ロゴ1つ）にする。画素の値の尺度はどの形式も同じ（AviUtlの尺度）なのでコピーするだけで、
 * 不透明度が範囲の外（0以下、16383より大きい）の値は、その色の値と一緒に0にする。フェードと開始・終了は0。
 *
 * @param logo 読み込んだロゴ
 * @param name ロゴの名前
 * @returns Miruneの形のロゴ
 */
export function toMiruneLgd(logo: ImportedLogo, name: string): LgdLogo {
  const pixels = Int16Array.from(logo.pixels);
  for (let i = 0; i < pixels.length; i += 2) {
    const dp = pixels[i] ?? 0;
    if (dp <= 0 || dp > DP_MAX) {
      pixels[i] = 0;
      pixels[i + 1] = 0;
    }
  }
  return {
    name,
    x: logo.x,
    y: logo.y,
    w: logo.w,
    h: logo.h,
    fadeIn: 0,
    fadeOut: 0,
    start: 0,
    end: 0,
    pixels,
  };
}
