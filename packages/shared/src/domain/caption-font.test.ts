import { describe, expect, it } from 'vitest';
import { extractCaptionFonts, resolveCaptionFont } from './caption-font';

const tagBytes = (name: string) =>
  Array.from({ length: name.length }, (_, i) => name.charCodeAt(i));

/** name表（Windows、英語）。試験用の小さな字体を組み立てる（本物の字体はリポジトリに入れない） */
function nameTable(family: string): Uint8Array {
  const text = new Uint8Array(family.length * 2);
  for (let i = 0; i < family.length; i += 1) text[i * 2 + 1] = family.charCodeAt(i);
  const out = new Uint8Array(18 + text.length);
  const v = new DataView(out.buffer);
  v.setUint16(2, 1);
  v.setUint16(4, 18);
  v.setUint16(6, 3);
  v.setUint16(8, 1);
  v.setUint16(10, 0x409);
  v.setUint16(12, 1);
  v.setUint16(14, text.length);
  out.set(text, 18);
  return out;
}

/** 表を並べたsfntをatの位置に書く（TTCでは複数のfontが同じファイルに入る）。次の空きの位置を返す */
function sfnt(
  file: Uint8Array,
  at: number,
  tables: [string, Uint8Array][],
  dataAt: number,
): number {
  const v = new DataView(file.buffer);
  v.setUint32(at, 0x00010000);
  v.setUint16(at + 4, tables.length);
  let cursor = dataAt;
  tables.forEach(([name, data], i) => {
    const rec = at + 12 + i * 16;
    file.set(tagBytes(name), rec);
    v.setUint32(rec + 4, 0x1234);
    v.setUint32(rec + 8, cursor);
    v.setUint32(rec + 12, data.length);
    file.set(data, cursor);
    cursor += (data.length + 3) & ~3;
  });
  return cursor;
}

function ttc(families: string[]): Uint8Array {
  const file = new Uint8Array(4096);
  const v = new DataView(file.buffer);
  file.set(tagBytes('ttcf'), 0);
  v.setUint32(4, 0x00010000);
  v.setUint32(8, families.length);
  let cursor = 12 + families.length * 4 + 64 * families.length;
  families.forEach((family, i) => {
    const at = 12 + families.length * 4 + i * 64;
    v.setUint32(12 + i * 4, at);
    cursor = sfnt(
      file,
      at,
      [
        ['head', new Uint8Array(54)],
        ['name', nameTable(family)],
      ],
      cursor,
    );
  });
  return file.subarray(0, cursor);
}

describe('extractCaptionFonts', () => {
  it('TTCから、字幅のそろう形だけを単体のTTFに組み直す', () => {
    const result = extractCaptionFonts(ttc(['Windows TV MaruGothic', 'Windows TV PMaruGothic']));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.fonts.map((f) => f.kind)).toEqual(['maru']);
    const ttf = result.fonts[0]!.ttf;
    const v = new DataView(ttf.buffer, ttf.byteOffset, ttf.byteLength);
    expect(v.getUint32(0)).toBe(0x00010000);
    expect(v.getUint16(4)).toBe(2);
    // 組み直したものをもう一度読める
    const again = extractCaptionFonts(ttf);
    expect(again.ok && again.fonts[0]?.kind).toBe('maru');
    // ファイル全体の合計が0xB1B0AFBAになる
    let sum = 0;
    for (let i = 0; i < ttf.length; i += 4) sum = (sum + v.getUint32(i)) >>> 0;
    expect(sum).toBe(0xb1b0afba);
  });

  it('太丸ゴシックとゴシックも見分ける', () => {
    const futo = extractCaptionFonts(ttc(['Windows TV FutoMaruGothic']));
    const gothic = extractCaptionFonts(ttc(['Windows TV PGothic', 'Windows TV Gothic']));
    expect(futo.ok && futo.fonts.map((f) => f.kind)).toEqual(['futo']);
    expect(gothic.ok && gothic.fonts.map((f) => f.kind)).toEqual(['gothic']);
  });

  it('3つの字体のどれでもなければ断る', () => {
    expect(extractCaptionFonts(ttc(['Windows TV PGothic']))).toEqual({
      ok: false,
      error: 'no_match',
    });
  });

  it('字体のファイルでなければ、切れていても断る', () => {
    expect(extractCaptionFonts(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]))).toEqual({
      ok: false,
      error: 'not_font',
    });
    const file = ttc(['Windows TV MaruGothic']);
    expect(extractCaptionFonts(file.subarray(0, 100))).toEqual({ ok: false, error: 'not_font' });
  });

  it('大きすぎるファイルは断る', () => {
    expect(extractCaptionFonts(new Uint8Array(33 * 1024 * 1024))).toEqual({
      ok: false,
      error: 'too_large',
    });
  });
});

describe('resolveCaptionFont', () => {
  it('選んでいなければ、丸ゴシックがあれば丸ゴシック、なければ同梱', () => {
    expect(resolveCaptionFont(null, ['maru', 'gothic'])).toBe('maru');
    expect(resolveCaptionFont(null, ['gothic'])).toBe('bundled');
  });
  it('入っていない字体を選んでいたら同梱で描く', () => {
    expect(resolveCaptionFont('futo', ['maru'])).toBe('bundled');
    expect(resolveCaptionFont('futo', ['futo'])).toBe('futo');
    expect(resolveCaptionFont('bundled', ['maru'])).toBe('bundled');
  });
});
