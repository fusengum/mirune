import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { ttfToWoff } from './woff';

/** 表を並べただけの小さなsfnt（中身の正しさは問わない） */
function sfnt(tables: { tag: string; data: Uint8Array }[]): Uint8Array {
  const pad4 = (n: number): number => (n + 3) & ~3;
  const size = tables.reduce((s, t) => s + pad4(t.data.length), 12 + 16 * tables.length);
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x00010000);
  view.setUint16(4, tables.length);
  let offset = 12 + 16 * tables.length;
  tables.forEach((t, i) => {
    const at = 12 + i * 16;
    for (let k = 0; k < 4; k += 1) view.setUint8(at + k, t.tag.charCodeAt(k));
    view.setUint32(at + 4, 0x12345678 + i);
    view.setUint32(at + 8, offset);
    view.setUint32(at + 12, t.data.length);
    out.set(t.data, offset);
    offset += pad4(t.data.length);
  });
  return out;
}

describe('ttfToWoff', () => {
  it('表ごとに縮め、展開すると元の表に戻る。縮まない表はそのまま入れる', async () => {
    const big = new Uint8Array(5000).fill(7);
    const tiny = new Uint8Array([1, 2, 3]);
    const woff = await ttfToWoff(
      sfnt([
        { tag: 'name', data: tiny },
        { tag: 'glyf', data: big },
      ]),
    );
    const view = new DataView(woff.buffer, woff.byteOffset, woff.byteLength);
    expect(view.getUint32(0)).toBe(0x774f4646);
    expect(view.getUint32(4)).toBe(0x00010000);
    expect(view.getUint32(8)).toBe(woff.length);
    expect(view.getUint16(12)).toBe(2);
    expect(view.getUint32(16)).toBe(12 + 16 * 2 + 4 + 5000);
    const read = (i: number) => {
      const at = 44 + i * 20;
      const tag = String.fromCharCode(...woff.subarray(at, at + 4));
      const offset = view.getUint32(at + 4);
      const compLength = view.getUint32(at + 8);
      const origLength = view.getUint32(at + 12);
      const body = woff.subarray(offset, offset + compLength);
      return {
        tag,
        checksum: view.getUint32(at + 16),
        data: compLength < origLength ? new Uint8Array(inflateSync(body)) : body,
        compressed: compLength < origLength,
      };
    };
    // 表は名前の順に並ぶ
    const glyf = read(0);
    const name = read(1);
    expect(glyf).toMatchObject({ tag: 'glyf', compressed: true, checksum: 0x12345679 });
    expect(glyf.data).toEqual(big);
    expect(name).toMatchObject({ tag: 'name', compressed: false, checksum: 0x12345678 });
    expect(name.data).toEqual(tiny);
  });
});
