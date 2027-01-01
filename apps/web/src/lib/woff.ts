/**
 * TTF（sfnt）をWOFF 1.0に変換する。字幕の字体を縮めて配るために使う。
 *
 * @see docs/design/playback.md §11.7
 * @module
 */
import { promisify } from 'node:util';
import { deflate } from 'node:zlib';

const deflateAsync = promisify(deflate);

/**
 * TTF（sfnt）をWOFF 1.0に包む。表ごとにzlibで縮め、縮まない表はそのまま入れる。
 * Next.jsはルートの応答のcontent-encodingを落とすので、字体そのものを縮めて配るために使う（docs/design/playback.md §11.7）。
 * 入力は組み直し済みのTTF（packages/shared の extractCaptionFonts の出力）を前提にし、表の範囲はそこで確かめてある
 *
 * @param ttf TTFのバイト列
 * @returns WOFF 1.0のバイト列
 */
export async function ttfToWoff(ttf: Uint8Array): Promise<Uint8Array> {
  const src = new DataView(ttf.buffer, ttf.byteOffset, ttf.byteLength);
  const numTables = src.getUint16(4);
  const tables: { tag: number; checksum: number; data: Uint8Array; origLength: number }[] = [];
  for (let i = 0; i < numTables; i += 1) {
    const at = 12 + i * 16;
    const offset = src.getUint32(at + 8);
    const length = src.getUint32(at + 12);
    const orig = ttf.subarray(offset, offset + length);
    const packed = new Uint8Array(await deflateAsync(orig));
    tables.push({
      tag: src.getUint32(at),
      checksum: src.getUint32(at + 4),
      data: packed.length < length ? packed : orig,
      origLength: length,
    });
  }
  tables.sort((a, b) => a.tag - b.tag);
  const pad4 = (n: number): number => (n + 3) & ~3;
  const headerSize = 44 + 20 * numTables;
  const total = tables.reduce((sum, t) => sum + pad4(t.data.length), headerSize);
  const totalSfntSize = tables.reduce((sum, t) => sum + pad4(t.origLength), 12 + 16 * numTables);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x774f4646); // 'wOFF'
  view.setUint32(4, src.getUint32(0)); // flavor
  view.setUint32(8, total);
  view.setUint16(12, numTables);
  view.setUint32(16, totalSfntSize);
  // バージョン・メタデータ・私用の欄は0のまま
  let offset = headerSize;
  tables.forEach((t, i) => {
    const at = 44 + i * 20;
    view.setUint32(at, t.tag);
    view.setUint32(at + 4, offset);
    view.setUint32(at + 8, t.data.length);
    view.setUint32(at + 12, t.origLength);
    view.setUint32(at + 16, t.checksum);
    out.set(t.data, offset);
    offset += pad4(t.data.length);
  });
  return out;
}
