/**
 * 字幕の字体。利用者が入れたWindows TVの字体のファイル（.ttc）から、字幕に使う3つの字体を取り出し、
 * ブラウザが読める単体のTTFに組み直す。webとテストで共有する。副作用なし。
 *
 * 送られたファイルは信頼できないので、大きさと範囲を確かめてから読む。
 *
 * @see docs/design/playback.md §11.7
 * @module
 */

/** 入れられる字体（Windows TVの3つ。字幅のそろう形のみ。P付きの形は使わない） */
export const captionFontKinds = ['maru', 'futo', 'gothic'] as const;
/** 入れられる字体の種類 */
export type CaptionFontKind = (typeof captionFontKinds)[number];
/** ユーザーが選べる字体。bundledは同梱の字体 */
export const captionFontChoices = [...captionFontKinds, 'bundled'] as const;
/** ユーザーが選んだ字体 */
export type CaptionFontChoice = (typeof captionFontChoices)[number];

/** 字体ごとのCSSのfont-family名と、画面に出す名前。family名は字体のファイルのnameの表と一致させる */
export const CAPTION_FONT_INFO: Record<CaptionFontKind, { family: string; label: string }> = {
  maru: { family: 'Windows TV MaruGothic', label: 'Windows TV丸ゴシック' },
  futo: { family: 'Windows TV FutoMaruGothic', label: 'Windows TV太丸ゴシック' },
  gothic: { family: 'Windows TV Gothic', label: 'Windows TVゴシック' },
};
/** 同梱の字体の、画面に出す名前 */
export const BUNDLED_CAPTION_FONT_LABEL = '同梱のフォント（Rounded M+）';

/** 1つのファイルの大きさの上限（Windows TVの字体のファイルは数MB） */
export const CAPTION_FONT_FILE_MAX_BYTES = 32 * 1024 * 1024;
/** 1回に送れるファイルの数（3つまとめて選べる） */
export const CAPTION_FONT_FILES_MAX = 3;

/**
 * 人ごとの選択を、描く字体に決める。選んでいない（null）なら、丸ゴシックが入っていれば丸ゴシック、なければ同梱。
 * 入っていない字体を選んでいた人も同梱で描く。
 *
 * @param choice 人ごとの選択。選んでいなければnull
 * @param installed 入っている字体
 * @returns 描く字体
 */
export function resolveCaptionFont(
  choice: CaptionFontChoice | null,
  installed: readonly CaptionFontKind[],
): CaptionFontChoice {
  if (choice === null) return installed.includes('maru') ? 'maru' : 'bundled';
  if (choice === 'bundled') return 'bundled';
  return installed.includes(choice) ? choice : 'bundled';
}

/**
 * 字体のファイルを受け付けられなかった理由。too_large：大きすぎる、not_font：字体として読めない、
 * no_match：3つの字体がどれも入っていない
 */
export type CaptionFontError = 'too_large' | 'not_font' | 'no_match';
/** 字体の取り出しの結果 */
export type CaptionFontResult =
  | { ok: true; fonts: { kind: CaptionFontKind; ttf: Uint8Array }[] }
  | { ok: false; error: CaptionFontError };

const MAX_FONTS_IN_FILE = 16;
const MAX_TABLES = 64;
const SFNT_VERSIONS = new Set([0x00010000, 0x4f54544f, 0x74727565]); // 1.0、OTTO、true

interface Table {
  tag: number;
  checksum: number;
  data: Uint8Array;
}

/** ファイルの範囲を確かめて読む。範囲を外れれば例外（呼び出し側がnot_fontにする） */
class Reader {
  readonly view: DataView;
  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  u16(at: number): number {
    return this.view.getUint16(at);
  }
  u32(at: number): number {
    return this.view.getUint32(at);
  }
  slice(at: number, length: number): Uint8Array {
    if (at < 0 || length < 0 || at + length > this.bytes.length) throw new RangeError('範囲外');
    return this.bytes.subarray(at, at + length);
  }
}

/**
 * 1つの字体の表の一覧を読む。
 *
 * @param r ファイルを読むReader
 * @param offset sfntの先頭の位置
 * @returns sfntのバージョンと、表の一覧
 * @throws RangeError sfntではない、表の数が正しくない、範囲を外れるとき
 */
function readTables(r: Reader, offset: number): { version: number; tables: Table[] } {
  const version = r.u32(offset);
  if (!SFNT_VERSIONS.has(version)) throw new RangeError('sfntではない');
  const count = r.u16(offset + 4);
  if (count === 0 || count > MAX_TABLES) throw new RangeError('表の数');
  const tables: Table[] = [];
  for (let i = 0; i < count; i += 1) {
    const rec = offset + 12 + i * 16;
    tables.push({
      tag: r.u32(rec),
      checksum: r.u32(rec + 4),
      data: r.slice(r.u32(rec + 8), r.u32(rec + 12)),
    });
  }
  return { version, tables };
}

const tag = (name: string): number =>
  ((name.charCodeAt(0) << 24) |
    (name.charCodeAt(1) << 16) |
    (name.charCodeAt(2) << 8) |
    name.charCodeAt(3)) >>>
  0;

/**
 * nameの表から、字体のファミリー名（name ID 1）を集める。Windows用とMac用の両方を集める。
 *
 * @param name nameの表
 * @returns ファミリー名
 */
function familyNames(name: Uint8Array): string[] {
  if (name.length < 6) return [];
  const view = new DataView(name.buffer, name.byteOffset, name.byteLength);
  const count = view.getUint16(2);
  const storage = view.getUint16(4);
  const names: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const rec = 6 + i * 12;
    if (rec + 12 > name.length) break;
    const platform = view.getUint16(rec);
    if (view.getUint16(rec + 6) !== 1 || (platform !== 3 && platform !== 1)) continue;
    const length = view.getUint16(rec + 8);
    const start = storage + view.getUint16(rec + 10);
    if (start + length > name.length) continue;
    const raw = name.subarray(start, start + length);
    names.push(
      platform === 3 ? new TextDecoder('utf-16be').decode(raw) : String.fromCharCode(...raw),
    );
  }
  return names;
}

/**
 * 表を並べて単体のTTFに組み直す。表の位置を付け直し、head.checkSumAdjustmentを計算し直す。
 *
 * @param version sfntのバージョン
 * @param tables 表の一覧
 * @returns TTFのバイト列
 */
function buildSfnt(version: number, tables: Table[]): Uint8Array {
  const sorted = [...tables].sort((a, b) => a.tag - b.tag);
  const count = sorted.length;
  let entrySelector = 0;
  while (2 ** (entrySelector + 1) <= count) entrySelector += 1;
  const searchRange = 2 ** entrySelector * 16;
  let size = 12 + count * 16;
  const offsets = sorted.map((t) => {
    const at = size;
    size += (t.data.length + 3) & ~3;
    return at;
  });
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, version);
  view.setUint16(4, count);
  view.setUint16(6, searchRange);
  view.setUint16(8, entrySelector);
  view.setUint16(10, count * 16 - searchRange);
  let headAt = -1;
  sorted.forEach((t, i) => {
    const rec = 12 + i * 16;
    const at = offsets[i] ?? 0;
    view.setUint32(rec, t.tag);
    view.setUint32(rec + 4, t.checksum);
    view.setUint32(rec + 8, at);
    view.setUint32(rec + 12, t.data.length);
    out.set(t.data, at);
    if (t.tag === tag('head') && t.data.length >= 12) headAt = at;
  });
  if (headAt >= 0) {
    view.setUint32(headAt + 8, 0);
    let sum = 0;
    for (let i = 0; i < size; i += 4) sum = (sum + view.getUint32(i)) >>> 0;
    view.setUint32(headAt + 8, (0xb1b0afba - sum) >>> 0);
  }
  return out;
}

/**
 * 送られたファイル（.ttcまたは単体のTTF・OTF）から、3つの字体のうち入っているものを取り出す。
 * どれも入っていなければno_match、字体のファイルとして読めなければnot_font。
 *
 * @param bytes 送られたファイルの中身
 * @returns 取り出した字体（単体のTTF）か、受け付けられなかった理由
 */
export function extractCaptionFonts(bytes: Uint8Array): CaptionFontResult {
  if (bytes.length > CAPTION_FONT_FILE_MAX_BYTES) return { ok: false, error: 'too_large' };
  try {
    const r = new Reader(bytes);
    let offsets: number[];
    if (r.u32(0) === tag('ttcf')) {
      const count = r.u32(8);
      if (count === 0 || count > MAX_FONTS_IN_FILE) return { ok: false, error: 'not_font' };
      offsets = Array.from({ length: count }, (_, i) => r.u32(12 + i * 4));
    } else {
      offsets = [0];
    }
    const found = new Map<CaptionFontKind, Uint8Array>();
    for (const offset of offsets) {
      const { version, tables } = readTables(r, offset);
      const name = tables.find((t) => t.tag === tag('name'));
      if (name === undefined) continue;
      const names = familyNames(name.data);
      for (const kind of captionFontKinds) {
        if (!found.has(kind) && names.includes(CAPTION_FONT_INFO[kind].family)) {
          found.set(kind, buildSfnt(version, tables));
        }
      }
    }
    if (found.size === 0) return { ok: false, error: 'no_match' };
    return { ok: true, fonts: [...found].map(([kind, ttf]) => ({ kind, ttf })) };
  } catch {
    return { ok: false, error: 'not_font' };
  }
}
