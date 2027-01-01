/**
 * 局の透かしロゴのデータ（.lgd）の読み書き。副作用なし。
 *
 * MakKiの透過性ロゴフィルタの形式（ver0.1）。ファイルの形として互換を保つだけで、コードはコピーしていない。
 * 構造体のパディングに頼らず、DataViewで位置を指定して書く。
 *
 *   位置 0   28バイト   文字列「<logo data file ver0.1>」のあと0で埋める
 *   位置 28   4バイト   含むロゴの数（ビッグエンディアン）。Miruneは常に1
 *   位置 32  32バイト   名前（終端の0を含む）
 *   位置 64  2×8バイト  x、y、h、w、fi、fo、st、ed（符号つき16 bit、リトルエンディアン）
 *   位置 80  12×w×hバイト 画素ごとにdp_y、y、dp_cb、cb、dp_cr、cr（符号つき16 bit、リトルエンディアン）。行の順
 *
 * @see docs/design/cm-detection.md §4.2
 * @module
 */

/** ファイルの先頭に置くシグネチャの文字列 */
export const LGD_SIGNATURE = '<logo data file ver0.1>';
const SIGNATURE_SIZE = 28;
const NAME_SIZE = 32;
/** ヘッダーの大きさ（バイト）。画素のデータはこの位置から始まる */
export const LGD_HEADER_SIZE = SIGNATURE_SIZE + 4 + NAME_SIZE + 2 * 8;
/** 1画素の値の数（dp_y、y、dp_cb、cb、dp_cr、cr） */
export const LGD_VALUES_PER_PIXEL = 6;

/** .lgdが持つロゴ1つ分のデータ */
export interface LgdLogo {
  /** 英数字と記号のみ（31文字まで） */
  name: string;
  /** ロゴの左上の横位置（画素） */
  x: number;
  /** ロゴの左上の縦位置（画素） */
  y: number;
  /** 幅（画素） */
  w: number;
  /** 高さ（画素） */
  h: number;
  /** フェードイン・アウトのフレーム数と、開始・終了のフレーム（Miruneは0） */
  fadeIn: number;
  fadeOut: number;
  start: number;
  end: number;
  /** w × h × 6の値（dp_y、y、dp_cb、cb、dp_cr、cr の順に、行の順） */
  pixels: Int16Array;
}

/** .lgdの形が正しくないときの例外 */
export class LgdFormatError extends Error {
  /**
   * @param message 理由の説明
   */
  constructor(message: string) {
    super(message);
    this.name = 'LgdFormatError';
  }
}

/**
 * 符号つき16 bitに収まる整数か。
 *
 * @param value 値
 * @returns 収まればtrue
 */
const isInt16 = (value: number): boolean =>
  Number.isInteger(value) && value >= -32768 && value <= 32767;

/**
 * .lgdのバイト列を作る。
 *
 * @param logo ロゴのデータ
 * @returns .lgdのバイト列
 * @throws {@link LgdFormatError} 名前、位置と大きさ、画素の値の数が正しくないとき
 */
export function writeLgd(logo: LgdLogo): Uint8Array {
  if (!/^[\x21-\x7e]{1,31}$/.test(logo.name)) {
    throw new LgdFormatError(`ロゴの名前は英数字と記号の31文字まで: ${logo.name}`);
  }
  const fields = [logo.x, logo.y, logo.h, logo.w, logo.fadeIn, logo.fadeOut, logo.start, logo.end];
  if (!fields.every(isInt16) || logo.w <= 0 || logo.h <= 0) {
    throw new LgdFormatError('ロゴの位置と大きさが16 bitに収まらない');
  }
  const count = logo.w * logo.h * LGD_VALUES_PER_PIXEL;
  if (logo.pixels.length !== count) {
    throw new LgdFormatError(`画素の値の数が合わない（${logo.pixels.length} / ${count}）`);
  }
  const bytes = new Uint8Array(LGD_HEADER_SIZE + count * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < LGD_SIGNATURE.length; i += 1) bytes[i] = LGD_SIGNATURE.charCodeAt(i);
  view.setUint32(SIGNATURE_SIZE, 1, false);
  for (let i = 0; i < logo.name.length; i += 1) {
    bytes[SIGNATURE_SIZE + 4 + i] = logo.name.charCodeAt(i);
  }
  let at = SIGNATURE_SIZE + 4 + NAME_SIZE;
  for (const value of fields) {
    view.setInt16(at, value, true);
    at += 2;
  }
  for (const value of logo.pixels) {
    view.setInt16(at, value, true);
    at += 2;
  }
  return bytes;
}

/**
 * .lgdのバイト列を読む。ver0.1の、最初のロゴのみ読む。
 *
 * @param bytes .lgdのバイト列
 * @returns ロゴのデータ
 * @throws {@link LgdFormatError} 形が違う、短すぎる、ロゴがないとき
 */
export function readLgd(bytes: Uint8Array): LgdLogo {
  if (bytes.length < LGD_HEADER_SIZE) throw new LgdFormatError('ロゴのデータが短すぎる');
  const signature = String.fromCharCode(...bytes.subarray(0, LGD_SIGNATURE.length));
  if (signature !== LGD_SIGNATURE) {
    throw new LgdFormatError(`ロゴのデータの形が違う（ver0.1のみ読める）: ${signature}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const logos = view.getUint32(SIGNATURE_SIZE, false);
  if (logos < 1) throw new LgdFormatError('ロゴのデータにロゴがない');
  const nameBytes = bytes.subarray(SIGNATURE_SIZE + 4, SIGNATURE_SIZE + 4 + NAME_SIZE);
  const nul = nameBytes.indexOf(0);
  const name = String.fromCharCode(...nameBytes.subarray(0, nul < 0 ? NAME_SIZE : nul));
  let at = SIGNATURE_SIZE + 4 + NAME_SIZE;
  const next = () => {
    const value = view.getInt16(at, true);
    at += 2;
    return value;
  };
  const [x, y, h, w, fadeIn, fadeOut, start, end] = Array.from({ length: 8 }, next) as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (w <= 0 || h <= 0) throw new LgdFormatError(`ロゴの大きさが正しくない: ${w}×${h}`);
  const count = w * h * LGD_VALUES_PER_PIXEL;
  if (bytes.length < LGD_HEADER_SIZE + count * 2) {
    throw new LgdFormatError('ロゴのデータが画素の途中で切れている');
  }
  const pixels = new Int16Array(count);
  for (let i = 0; i < count; i += 1) pixels[i] = next();
  return { name, x, y, w, h, fadeIn, fadeOut, start, end, pixels };
}

/**
 * ロゴの名前を作る（docs/design/cm-detection.md §4.2）。
 *
 * @param serviceId 局のservice_id
 * @param logoId ロゴのid
 * @returns `mirune-<service_id>-<ロゴのid>`の形の名前（31文字まで）
 */
export const lgdName = (serviceId: number, logoId: number): string =>
  `mirune-${serviceId}-${logoId}`.slice(0, 31);
