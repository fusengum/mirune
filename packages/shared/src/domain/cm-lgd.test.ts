import { describe, expect, it } from 'vitest';
import { LGD_HEADER_SIZE, LgdFormatError, lgdName, readLgd, writeLgd } from './cm-lgd';

const logo = (overrides: Partial<Parameters<typeof writeLgd>[0]> = {}) => {
  const w = 3;
  const h = 2;
  const pixels = new Int16Array(w * h * 6);
  for (let i = 0; i < pixels.length; i += 1) pixels[i] = (i % 2 === 0 ? 1 : -1) * (i * 97 - 300);
  return {
    name: 'mirune-1024-7',
    x: 1310,
    y: 70,
    w,
    h,
    fadeIn: 0,
    fadeOut: 0,
    start: 0,
    end: 0,
    pixels,
    ...overrides,
  };
};

describe('.lgd（MakKiの形式 ver0.1）', () => {
  it('書いて読み直すと同じ', () => {
    const original = logo();
    expect(readLgd(writeLgd(original))).toEqual(original);
  });

  it('ヘッダーの80バイトの並び（文字列、ビッグエンディアンの数、名前、リトルエンディアンの座標）', () => {
    const bytes = writeLgd(logo());
    expect(bytes.length).toBe(LGD_HEADER_SIZE + 3 * 2 * 6 * 2);
    expect(LGD_HEADER_SIZE).toBe(80);
    const expected = new Uint8Array(80);
    expected.set(new TextEncoder().encode('<logo data file ver0.1>'), 0);
    // ロゴの数1（ビッグエンディアン）
    expected.set([0, 0, 0, 1], 28);
    expected.set(new TextEncoder().encode('mirune-1024-7'), 32);
    // x=1310（0x051E）、y=70、h=2、w=3、fi・fo・st・ed=0（リトルエンディアン）
    expected.set([0x1e, 0x05, 70, 0, 2, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0], 64);
    expect(Array.from(bytes.subarray(0, 80))).toEqual(Array.from(expected));
  });

  it('画素は行の順に、dp_y、y、dp_cb、cb、dp_cr、crのリトルエンディアン', () => {
    const pixels = new Int16Array(1 * 1 * 6);
    pixels.set([1000, -1, 500, 2047, 0, -2048]);
    const bytes = writeLgd(logo({ w: 1, h: 1, pixels }));
    expect(Array.from(bytes.subarray(80))).toEqual([
      0xe8, 0x03, 0xff, 0xff, 0xf4, 0x01, 0xff, 0x07, 0x00, 0x00, 0x00, 0xf8,
    ]);
  });

  it('形の違うものは読めない', () => {
    const bytes = writeLgd(logo());
    expect(() => readLgd(bytes.subarray(0, 40))).toThrow(LgdFormatError);
    const other = bytes.slice();
    other[21] = '2'.charCodeAt(0);
    expect(() => readLgd(other)).toThrow(/ver0.1/);
    expect(() => readLgd(bytes.subarray(0, bytes.length - 2))).toThrow(/切れている/);
  });

  it('名前と値の範囲を確かめる', () => {
    expect(() => writeLgd(logo({ name: 'ロゴ' }))).toThrow(LgdFormatError);
    expect(() => writeLgd(logo({ name: 'x'.repeat(32) }))).toThrow(LgdFormatError);
    expect(() => writeLgd(logo({ x: 40000 }))).toThrow(LgdFormatError);
    expect(() => writeLgd(logo({ pixels: new Int16Array(5) }))).toThrow(/数が合わない/);
  });

  it('名前は mirune-<service_id>-<ロゴのid>', () => {
    expect(lgdName(1024, 7)).toBe('mirune-1024-7');
  });
});
