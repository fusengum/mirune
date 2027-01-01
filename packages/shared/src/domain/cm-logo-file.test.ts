import { describe, expect, it } from 'vitest';
import { readLgd, writeLgd } from './cm-lgd';
import {
  IMPORTED_LOGO_LIMITS,
  LOGO_FILE_MAX_BYTES,
  checkImportedLogoFit,
  parseLogoFile,
  toMiruneLgd,
} from './cm-logo-file';

/*
 * 見本のファイルはここで合成する（実際の局のロゴのデータはリポジトリに入れない）。
 * 形は MakKi の logo.h（ver0.1）、rigaya の delogo の logo.h（ver0.2）、Amatsukaze の AMTLogo.h（拡張ヘッダー）に合わせた。
 */

interface Sample {
  name?: Uint8Array | string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  fill?: (i: number) => [number, number, number, number, number, number];
}

const ascii = (text: string): Uint8Array => new TextEncoder().encode(text);

/** 架空のロゴ：中央の四角だけ不透明度500、輝度は白に近い値 */
const defaultFill =
  (w: number, h: number) =>
  (i: number): [number, number, number, number, number, number] => {
    const x = i % w;
    const y = Math.floor(i / w);
    const inside = x >= 2 && x < w - 2 && y >= 2 && y < h - 2;
    return inside ? [500, 3800, 500, 10, 500, -10] : [0, 0, 0, 0, 0, 0];
  };

function logoBytes(version: 1 | 2, sample: Sample): Uint8Array {
  const w = sample.w ?? 24;
  const h = sample.h ?? 12;
  const nameSize = version === 1 ? 32 : 256;
  const headerSize = version === 1 ? 48 : 512;
  const bytes = new Uint8Array(headerSize + w * h * 12);
  const view = new DataView(bytes.buffer);
  const name =
    typeof sample.name === 'string' ? ascii(sample.name) : (sample.name ?? ascii('架空'));
  bytes.set(name.subarray(0, nameSize - 1), 0);
  const fields = [sample.x ?? 1300, sample.y ?? 60, h, w, 3, 4, 5, 6];
  fields.forEach((value, n) => {
    view.setInt16(nameSize + n * 2, value, true);
  });
  if (version === 2) bytes[nameSize + 16] = 1; // auto_fade
  const fill = sample.fill ?? defaultFill(w, h);
  for (let i = 0; i < w * h; i += 1) {
    fill(i).forEach((value, k) => {
      view.setInt16(headerSize + (i * 6 + k) * 2, value, true);
    });
  }
  return bytes;
}

function fileBytes(version: 1 | 2, logos: Uint8Array[], declared = logos.length): Uint8Array {
  const head = new Uint8Array(32);
  head.set(ascii(`<logo data file ver0.${version}>`), 0);
  new DataView(head.buffer).setUint32(28, declared, false);
  const total = logos.reduce((n, l) => n + l.length, head.length);
  const out = new Uint8Array(total);
  out.set(head, 0);
  let at = head.length;
  for (const logo of logos) {
    out.set(logo, at);
    at += logo.length;
  }
  return out;
}

/** Amatsukaze：ver0.1のロゴ1つ ＋ 拡張ヘッダー540バイト ＋ 係数（ここでは0で埋める） */
function amatsukazeBytes(frame: { width: number; height: number }, serviceId: number): Uint8Array {
  const w = 24;
  const h = 12;
  const base = fileBytes(1, [logoBytes(1, { w, h, x: 1300, y: 60 })]);
  const ext = new Uint8Array(540 + (w * h + (w / 2) * (h / 2) * 2) * 2 * 4);
  const view = new DataView(ext.buffer);
  [0x12345, 1, w, h, 1, 1, frame.width, frame.height, 1300, 60].forEach((value, n) => {
    view.setInt32(n * 4, value, true);
  });
  ext.set(ascii('SID-sample'), 40);
  view.setInt32(296, serviceId, true);
  const out = new Uint8Array(base.length + ext.length);
  out.set(base, 0);
  out.set(ext, base.length);
  return out;
}

describe('ロゴのデータの読み込み', () => {
  it('ver0.1のロゴ1つ（AviUtlのロゴ解析の .lgd）', () => {
    const result = parseLogoFile(fileBytes(1, [logoBytes(1, { name: 'SAMPLE 1440x1080' })]));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.file).toMatchObject({
      version: 'v1',
      kind: 'lgd',
      declared: 1,
      truncated: false,
      amatsukaze: null,
    });
    const [logo] = result.file.logos;
    expect(logo).toMatchObject({
      index: 0,
      name: 'SAMPLE 1440x1080',
      x: 1300,
      y: 60,
      w: 24,
      h: 12,
      opaquePixels: 20 * 8,
      problem: null,
    });
    expect(Array.from(logo?.pixels.subarray(0, 6) ?? [])).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it('ver0.2のロゴ1つ（.lgd2。ヘッダーが512バイト、名前が256バイト）', () => {
    const long = 'L'.repeat(200);
    const result = parseLogoFile(fileBytes(2, [logoBytes(2, { name: long, x: 1700, y: 20 })]));
    expect(result.ok && result.file).toMatchObject({ version: 'v2', kind: 'lgd2' });
    if (!result.ok) return;
    expect(result.file.logos[0]).toMatchObject({ x: 1700, y: 20, w: 24, h: 12, problem: null });
    // 名前は表示のために64文字で切る
    expect(result.file.logos[0]?.name).toBe('L'.repeat(64));
  });

  it('1つのファイルに複数のロゴ（ロゴデータパック .ldp・.ldp2）', () => {
    for (const version of [1, 2] as const) {
      const result = parseLogoFile(
        fileBytes(version, [
          logoBytes(version, { name: 'A', w: 20, h: 10 }),
          logoBytes(version, { name: 'B', w: 30, h: 14, x: 10, y: 10 }),
          logoBytes(version, { name: 'C', w: 16, h: 16 }),
        ]),
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.file.kind).toBe(version === 1 ? 'ldp' : 'ldp2');
      expect(result.file.logos.map((l) => [l.index, l.name, l.w, l.h])).toEqual([
        [0, 'A', 20, 10],
        [1, 'B', 30, 14],
        [2, 'C', 16, 16],
      ]);
    }
  });

  it('Amatsukazeのロゴ（ver0.1 ＋ 拡張ヘッダー）から、映像の大きさとサービスIDを読む', () => {
    const result = parseLogoFile(amatsukazeBytes({ width: 1440, height: 1080 }, 1024));
    expect(result.ok && result.file).toMatchObject({
      kind: 'amatsukaze',
      amatsukaze: { frame: { width: 1440, height: 1080 }, serviceId: 1024 },
    });
    // 拡張ヘッダーの形が合わなければ、ふつうの .lgdとして読む
    const broken = amatsukazeBytes({ width: 1440, height: 1080 }, 1024);
    const at = 32 + 48 + 24 * 12 * 12;
    broken[at] = 0;
    const plain = parseLogoFile(broken);
    expect(plain.ok && plain.file).toMatchObject({ kind: 'lgd', amatsukaze: null });
  });

  it('名前はUTF-8でなければShift_JISとして読む', () => {
    // 「日テレ」でない架空の名前「架空局」のShift_JIS
    const sjis = new Uint8Array([0x89, 0xcb, 0x8b, 0xf3, 0x8b, 0xc7]);
    const result = parseLogoFile(fileBytes(1, [logoBytes(1, { name: sjis })]));
    expect(result.ok && result.file.logos[0]?.name).toBe('架空局');
    const utf8 = parseLogoFile(fileBytes(2, [logoBytes(2, { name: '架空局 1920x1080' })]));
    expect(utf8.ok && utf8.file.logos[0]?.name).toBe('架空局 1920x1080');
  });

  it('ロゴのデータでないもの・空のもの・多すぎるもの・大きすぎるものは読まない', () => {
    expect(parseLogoFile(new Uint8Array(10))).toEqual({ ok: false, error: 'not_logo_file' });
    const png = new Uint8Array(64);
    png.set([0x89, 0x50, 0x4e, 0x47]);
    expect(parseLogoFile(png)).toEqual({ ok: false, error: 'not_logo_file' });
    const v3 = fileBytes(1, [logoBytes(1, {})]);
    v3[21] = '3'.charCodeAt(0);
    expect(parseLogoFile(v3)).toEqual({ ok: false, error: 'not_logo_file' });
    expect(parseLogoFile(fileBytes(1, [], 0))).toEqual({ ok: false, error: 'empty' });
    expect(parseLogoFile(fileBytes(1, [logoBytes(1, {})], 101))).toEqual({
      ok: false,
      error: 'too_many_logos',
    });
    expect(parseLogoFile(new Uint8Array(LOGO_FILE_MAX_BYTES + 1))).toEqual({
      ok: false,
      error: 'file_too_large',
    });
  });

  it('途中で切れたファイルは、読めたロゴまでを返す。1つも読めなければ壊れている', () => {
    const whole = fileBytes(1, [logoBytes(1, { name: 'A' }), logoBytes(1, { name: 'B' })]);
    const cut = parseLogoFile(whole.subarray(0, whole.length - 10));
    expect(cut.ok && cut.file.truncated).toBe(true);
    expect(cut.ok && cut.file.logos.map((l) => l.name)).toEqual(['A']);
    expect(parseLogoFile(whole.subarray(0, 32 + 48 + 100))).toEqual({
      ok: false,
      error: 'broken',
    });
    // 大きさが0のロゴは読めない（続くロゴの位置も分からない）
    expect(parseLogoFile(fileBytes(1, [logoBytes(1, { w: 0, h: 0 })]))).toEqual({
      ok: false,
      error: 'broken',
    });
    // 数が実際より多い
    const more = parseLogoFile(fileBytes(1, [logoBytes(1, {})], 3));
    expect(more.ok && more.file).toMatchObject({ declared: 3, truncated: true });
  });

  it('大きすぎるロゴと、不透明な画素がほとんどないロゴは使えない', () => {
    const big = parseLogoFile(
      fileBytes(1, [logoBytes(1, { w: IMPORTED_LOGO_LIMITS.maxWidth + 2, h: 10 })]),
    );
    expect(big.ok && big.file.logos[0]?.problem).toBe('too_large');
    const blank = parseLogoFile(
      fileBytes(1, [logoBytes(1, { fill: () => [10, 4000, 0, 0, 0, 0] })]),
    );
    expect(blank.ok && blank.file.logos[0]).toMatchObject({ opaquePixels: 0, problem: 'no_logo' });
  });
});

describe('局の録画に合うか', () => {
  const frame = { width: 1440, height: 1080 };
  it('映像の中に収まる', () => {
    expect(checkImportedLogoFit({ x: 1300, y: 60, w: 140, h: 40 }, frame, null)).toBeNull();
    expect(checkImportedLogoFit({ x: 0, y: 0, w: 1440, h: 1080 }, frame, null)).toBeNull();
  });
  it('はみ出すもの（1920×1080の局のロゴを1440×1080の局に当てたとき）', () => {
    expect(checkImportedLogoFit({ x: 1740, y: 14, w: 144, h: 76 }, frame, null)).toBe('outside');
    expect(checkImportedLogoFit({ x: -2, y: 10, w: 20, h: 20 }, frame, null)).toBe('outside');
    expect(checkImportedLogoFit({ x: 1300, y: 1060, w: 20, h: 22 }, frame, null)).toBe('outside');
  });
  it('解析した映像の大きさが分かれば（Amatsukaze）、違う大きさは断る（SDなど）', () => {
    expect(
      checkImportedLogoFit({ x: 600, y: 20, w: 60, h: 30 }, frame, { width: 720, height: 480 }),
    ).toBe('other_resolution');
    expect(checkImportedLogoFit({ x: 600, y: 20, w: 60, h: 30 }, frame, frame)).toBeNull();
  });
});

describe('Miruneの形への変換', () => {
  it('ver0.2のロゴをver0.1で書き、logoframeの読む形にする（画素の値はそのまま）', () => {
    const parsed = parseLogoFile(fileBytes(2, [logoBytes(2, { name: 'L'.repeat(100) })]));
    if (!parsed.ok) throw new Error('読めない');
    const logo = parsed.file.logos[0];
    if (logo === undefined) throw new Error('ロゴがない');
    const bytes = writeLgd(toMiruneLgd(logo, 'mirune-1024-7'));
    expect(String.fromCharCode(...bytes.subarray(0, 23))).toBe('<logo data file ver0.1>');
    const back = readLgd(bytes);
    expect(back).toMatchObject({
      name: 'mirune-1024-7',
      x: 1300,
      y: 60,
      w: 24,
      h: 12,
      fadeIn: 0,
      fadeOut: 0,
      start: 0,
      end: 0,
    });
    expect(Array.from(back.pixels)).toEqual(Array.from(logo.pixels));
  });

  it('不透明度が範囲の外の値は、色の値と一緒に0にする', () => {
    const parsed = parseLogoFile(
      fileBytes(1, [
        logoBytes(1, {
          w: 4,
          h: 4,
          fill: (i) => (i === 0 ? [-5, 100, 20000, 30, 600, -40] : [500, 3800, 500, 0, 500, 0]),
        }),
      ]),
    );
    if (!parsed.ok || parsed.file.logos[0] === undefined) throw new Error('読めない');
    const out = toMiruneLgd(parsed.file.logos[0], 'mirune-1-1');
    expect(Array.from(out.pixels.subarray(0, 6))).toEqual([0, 0, 0, 0, 600, -40]);
  });
});
